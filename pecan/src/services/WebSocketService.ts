import { createCanProcessor, setActiveDbcText } from '../utils/canProcessor';
import { listDBCFiles, fetchAndApplyDBC } from './DbcService';
import { getBaseStationConfig, isViewerOnly } from '../lib/baseStation';

export type MessageHandler = (data: any) => void;

/** localStorage: one WebSocket URL per line; 2+ lines enables failover with timeout. */
export const PECAN_WS_CANDIDATES_KEY = 'pecan-ws-candidates';

/**
 * Used when `pecan-ws-candidates` is unset/empty and there is no custom / Vite URL:
 * try track base station first, then the public demo relay.
 *
 * The relay URL appends `?token=` from VITE_RELAY_TOKEN at build time. The
 * token is injected by CI from a GitHub Actions secret; without it the relay
 * candidate is omitted (LAN base + demo only).
 */
const RELAY_TOKEN = import.meta.env.VITE_RELAY_TOKEN as string | undefined;
const RELAY_URL = RELAY_TOKEN
  ? `wss://ws-relay.westernformularacing.org?token=${encodeURIComponent(RELAY_TOKEN)}`
  : null;

export const DEFAULT_WS_FAILOVER_URLS: readonly string[] = [
  'ws://10.71.1.10:9080',
  ...(RELAY_URL ? [RELAY_URL] : []),
  'wss://ws-demo.westernformularacing.org',
];

const WS_LAST_OK_KEY = 'pecan-ws-last-ok';
const CANDIDATE_TIMEOUT_MS = 2500;
const MAX_RECONNECT_DELAY_MS = 10000;
/** A socket this quiet when the page wakes may be left over from a lost connection. */
const WAKE_STALE_AFTER_MS = 5000;

const PRIVATE_LAN_HOST = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|\.(local|wfr)$/;

/** Server response after a successful `can_send` / `can_send_batch`. */
export type UplinkAckMessage = {
  type: 'uplink_ack';
  ref: string;
  status: 'queued' | 'sent' | string;
  reason: string | null;
};

/** Server error payload for failed uplink or protocol errors. */
export type WsErrorMessage = {
  type: 'error';
  code: string;
  message: string;
};

export interface ConnectionStatus {
  connected: boolean;
  url: string;
  error?: string;
}

export class WebSocketService {
  private ws: WebSocket | null = null;
  private processor: any = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private reconnectDelay = 2000;
  private messageCount = 0;
  private messageListeners = new Map<string, Set<MessageHandler>>();
  private suppressIngestion = false;
  /** While a simulation plays, the socket's own messages are dropped. */
  private simulating = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMessageAt = 0;
  private wakeHandler: (() => void) | null = null;

  async initialize() {
    this.disconnect();

    // 1. Initialize CAN processor FIRST
    try {
      if (!this.processor) {
        this.processor = await createCanProcessor();
        console.log('[WebSocket] CAN processor initialized');
      }
    } catch (error) {
      console.error('[WebSocket] Failed to initialize CAN processor:', error);
      return;
    }

    // 2. Load DBC (internal mode only)
    if (import.meta.env.VITE_INTERNAL) {
      try {
        const saved = localStorage.getItem('dbc-selected-file');
        const listResult = await listDBCFiles();
        if (listResult.ok && listResult.files && listResult.files.length > 0) {
          const target =
            listResult.files.find((f) => f.name === saved) ?? listResult.files[0];
          const applyResult = await fetchAndApplyDBC(target.name);
          console.log(
            '[WebSocket] DBC loaded:',
            applyResult.message,
            applyResult.commitSha ?? ''
          );
        } else {
          console.warn('[WebSocket] Could not list DBC files:', listResult.message);
        }
      } catch (err) {
        console.warn('[WebSocket] DBC fetch failed, using cached/default:', err);
      }
    }

    // 3. Connect WebSocket
    await this.connect();
  }

  private getPrimaryWsUrl(): string {
    const isSecure = window.location.protocol === 'https:';
    const protocol = isSecure ? 'wss' : 'ws';
    const port = isSecure ? '9443' : '9080';

    let wsUrl: string;
    const customUrl = localStorage.getItem('custom-ws-url');

    if (customUrl) {
      wsUrl = customUrl;
    } else if (import.meta.env.VITE_WS_URL) {
      wsUrl = import.meta.env.VITE_WS_URL;
    } else {
      const hostname = window.location.hostname;
      const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
      const isRpiNetwork = hostname.startsWith('192.');
      if (isLocalhost || isRpiNetwork) {
        wsUrl = `${protocol}://${hostname}:${port}`;
      } else {
        wsUrl = `wss://ws-demo.westernformularacing.org`;
      }
    }

    return this.normalizeWsUrl(wsUrl, protocol);
  }

  private normalizeWsUrl(wsUrl: string, defaultProtocol?: string): string {
    const isSecure = window.location.protocol === 'https:';
    const protocol = defaultProtocol ?? (isSecure ? 'wss' : 'ws');
    let out = wsUrl;
    if (out && !out.startsWith('ws://') && !out.startsWith('wss://')) {
      out = `${protocol}://${out}`;
    }
    // On HTTPS pages, ws:// is blocked by mixed-content. Upgrade to wss://.
    // For public hostnames behind a proxy (e.g. Cloudflare tunnel), strip the
    // relay's internal port (:9089) since edge serves on 443.
    if (isSecure && out.startsWith('ws://')) {
      out = 'wss://' + out.slice('ws://'.length);
    }
    if (isSecure && out.startsWith('wss://')) {
      try {
        const u = new URL(out);
        const isLan =
          u.hostname === 'localhost' ||
          /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) ||
          u.hostname.endsWith('.local');
        if (!isLan && u.port === '9089') {
          u.port = '';
          out = u.toString();
        }
      } catch {
        // ignore parse errors
      }
    }
    return out;
  }

  /** The telemetry server on the Pi that served this page, if a Pi served it. */
  private baseStationWsUrl(): string | null {
    const baseStation = getBaseStationConfig();
    if (!baseStation) return null;

    const isSecure = window.location.protocol === 'https:';
    const protocol = isSecure ? 'wss' : 'ws';
    const port = isSecure ? 9443 : baseStation.wsPort;
    return `${protocol}://${window.location.hostname}:${port}`;
  }

  private resolveCandidateUrls(): string[] {
    const isSecure = window.location.protocol === 'https:';
    const protocol = isSecure ? 'wss' : 'ws';
    const baseStationUrl = this.baseStationWsUrl();

    // Viewers can't reach Settings, so a saved URL could never be corrected. Using
    // only this Pi also rules out showing the public demo feed as if it were the car.
    if (baseStationUrl && isViewerOnly()) {
      return [baseStationUrl];
    }

    const raw = localStorage.getItem(PECAN_WS_CANDIDATES_KEY);
    if (raw?.trim()) {
      const lines = raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length >= 1) {
        return lines.map((u) => this.normalizeWsUrl(u, protocol));
      }
    }

    if (localStorage.getItem('custom-ws-url')?.trim()) {
      return [this.getPrimaryWsUrl()];
    }

    if (baseStationUrl) {
      return [baseStationUrl];
    }

    if (import.meta.env.VITE_WS_URL) {
      return [this.getPrimaryWsUrl()];
    }

    const hostname = window.location.hostname;
    const defaultUrls = [...DEFAULT_WS_FAILOVER_URLS];
    const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
    if (isLocalhost || (!isSecure && PRIVATE_LAN_HOST.test(hostname))) {
      defaultUrls.unshift(`${protocol}://${hostname}:9080`);
    }

    return [...new Set(defaultUrls)].map((u) => this.normalizeWsUrl(u, protocol));
  }

  private orderFailoverCandidates(urls: string[]): string[] {
    if (urls.length < 2) return urls;
    try {
      const last = sessionStorage.getItem(WS_LAST_OK_KEY);
      if (last && urls.includes(last)) {
        return [last, ...urls.filter((u) => u !== last)];
      }
    } catch {
      /* ignore */
    }
    return urls;
  }

  private tryConnectUrl(url: string, timeoutMs: number): Promise<WebSocket | null> {
    return new Promise((resolve) => {
      let settled = false;

      const done = (sock: WebSocket | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(tid);
        resolve(sock);
      };

      let sock: WebSocket;
      try {
        sock = new WebSocket(url);
      } catch {
        done(null);
        return;
      }

      const tid = window.setTimeout(() => {
        try {
          sock.close();
        } catch {}
        done(null);
      }, timeoutMs);

      sock.onopen = () => done(sock);
      sock.onerror = () => {
        if (sock.readyState !== WebSocket.OPEN) done(null);
      };
    });
  }

  private async connect() {
    if (getBaseStationConfig()) {
      this.installWakeListeners();
    }

    const urls = this.resolveCandidateUrls();
    if (urls.length >= 2) {
      await this.connectWithFailover(urls);
    } else {
      this.startSingleConnection(urls[0]);
    }
  }

  private async connectWithFailover(urls: string[]) {
    let toTry = this.orderFailoverCandidates(urls);

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const lanFirst = toTry.filter((u) => u.startsWith('ws://'));
      const rest = toTry.filter((u) => !u.startsWith('ws://'));
      toTry = [...lanFirst, ...rest];
    }

    console.log('[WebSocket] Failover mode, candidates:', toTry);

    for (let i = 0; i < toTry.length; i++) {
      const url = toTry[i];
      console.log(`[WebSocket] Trying (${i + 1}/${toTry.length}): ${url}`);
      const sock = await this.tryConnectUrl(url, CANDIDATE_TIMEOUT_MS);

      if (sock) {
        this.ws = sock;
        this.bindSocketHandlers(sock, url);
        return;
      }
    }

    console.error('[WebSocket] All candidate URLs failed');
    this.notify('status', {
      connected: false,
      url: '',
      error: 'All WebSocket candidates failed',
    });
  }

  private startSingleConnection(wsUrl: string) {
    console.log(`[WebSocket] Connecting to: ${wsUrl}`);
    try {
      this.ws = new WebSocket(wsUrl);
      this.bindSocketHandlers(this.ws, wsUrl);
    } catch (error) {
      console.error('[WebSocket] Connection failed:', error);
      this.notify('status', { connected: false, url: wsUrl, error: String(error) });
    }
  }

  private bindSocketHandlers(socket: WebSocket, wsUrl: string) {
    socket.onopen = () => {
      console.log('[WebSocket] Connected');
      try {
        sessionStorage.setItem(WS_LAST_OK_KEY, wsUrl);
      } catch {}
      this.reconnectAttempts = 0;
      this.messageCount = 0;
      this.notify('__connect__', {});
      this.notify('status', { connected: true, url: wsUrl });
    };

    socket.onmessage = async (event) => {
      this.lastMessageAt = Date.now();
      try {
        if (this.messageCount < 3) {
          console.log(`[WebSocket] Message #${this.messageCount + 1}:`, event.data);
        }

        if (
          this.messageCount === 10 ||
          this.messageCount === 100 ||
          (this.messageCount > 0 && this.messageCount % 1000 === 0)
        ) {
          console.log(`[WebSocket] Received ${this.messageCount} messages`);
        }

        const messageData = JSON.parse(event.data);
        if (this.simulating) return;
        await this.dispatch(messageData);
      } catch (error) {
        console.error('[WebSocket] Error processing message:', error);
      }
    };

    socket.onerror = () => {
      this.notify('status', { connected: false, url: wsUrl, error: 'Connection error' });
    };

    socket.onclose = (event) => {
      // A socket replaced by reconnect() can close late and must not report over,
      // or start a second connection alongside, the one that replaced it.
      const isReplaced = this.ws !== null && this.ws !== socket;
      if (isReplaced) return;

      this.notify('status', {
        connected: false,
        url: wsUrl,
        error: `Socket closed (code: ${event.code})`,
      });

      if (event.code !== 1000) {
        this.scheduleReconnect();
      }
    };
  }

  /** Hands a message to every listener, as if it had just arrived. */
  private async dispatch(messageData: unknown) {
    const message = messageData as { type?: unknown; format?: unknown; content?: unknown } | null;
    if (message?.type === 'dbc_update' && message.format === 'dbc' && typeof message.content === 'string') {
      setActiveDbcText(message.content);
      this.processor = await createCanProcessor();
    }

    if (typeof message?.type === 'string' && message.type) {
      this.notify(message.type, messageData);
    }

    this.notify('raw', messageData);

    const decoded = this.processor?.processWebSocketMessage(messageData);
    if (decoded) {
      if (this.messageCount < 3) {
        console.log(`[WebSocket] Decoded message(s):`, decoded);
      }
      this.notify('decoded', decoded);
    }

    this.messageCount++;
  }

  private scheduleReconnect() {
    if (this.reconnectTimer !== null) return;

    // A phone that leaves the hotspot should recover whenever it comes back.
    const limit = getBaseStationConfig() ? Infinity : this.maxReconnectAttempts;
    if (this.reconnectAttempts >= limit) return;

    this.reconnectAttempts++;
    const delay = Math.min(this.reconnectDelay * this.reconnectAttempts, MAX_RECONNECT_DELAY_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private installWakeListeners() {
    if (this.wakeHandler) return;

    this.wakeHandler = () => {
      if (document.visibilityState !== 'visible') return;
      const isFresh = Date.now() - this.lastMessageAt < WAKE_STALE_AFTER_MS;
      if (this.isConnected() && isFresh) return;
      this.reconnect();
    };
    window.addEventListener('online', this.wakeHandler);
    document.addEventListener('visibilitychange', this.wakeHandler);
  }

  private removeWakeListeners() {
    if (!this.wakeHandler) return;

    window.removeEventListener('online', this.wakeHandler);
    document.removeEventListener('visibilitychange', this.wakeHandler);
    this.wakeHandler = null;
  }

  send(data: Record<string, unknown>) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  sendCanMessage(canId: number, data: number[], ref: string): boolean {
    if (!this.isConnected()) return false;
    this.send({ type: 'can_send', ref, canId, data });
    return true;
  }

  sendCanBatch(messages: Array<{ canId: number; data: number[] }>, ref: string): boolean {
    if (!this.isConnected()) return false;
    this.send({ type: 'can_send_batch', ref, messages });
    return true;
  }

  on(type: string, handler: MessageHandler) {
    if (!this.messageListeners.has(type)) {
      this.messageListeners.set(type, new Set());
    }
    this.messageListeners.get(type)!.add(handler);
  }

  off(type: string, handler: MessageHandler) {
    this.messageListeners.get(type)?.delete(handler);
  }

  private notify(type: string, data: any) {
    const listeners = this.messageListeners.get(type);
    if (listeners) {
      listeners.forEach((handler) => handler(data));
    }
  }

  disconnect() {
    this.clearReconnectTimer();
    this.removeWakeListeners();
    if (this.ws) {
      this.ws.close(1000, 'Manual disconnect');
      this.ws = null;
    }
  }

  public reconnect() {
    this.disconnect();
    this.reconnectAttempts = 0;
    void this.connect();
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public setSuppressIngestion(suppress: boolean) {
    this.suppressIngestion = suppress;
  }

  public isIngestionSuppressed(): boolean {
    return this.suppressIngestion;
  }

  /** Drop the socket's messages while a simulation stands in for the car. */
  public setSimulating(simulating: boolean) {
    this.simulating = simulating;
  }

  public isSimulating(): boolean {
    return this.simulating;
  }

  /** A simulated message, handled exactly like one from the socket. */
  public async injectSimulated(messageData: unknown): Promise<void> {
    if (!this.simulating) return;
    try {
      this.processor ??= await createCanProcessor();
      await this.dispatch(messageData);
    } catch (error) {
      console.error('[WebSocket] Error processing simulated message:', error);
    }
  }

  public getMessageCount(): number {
    return this.messageCount;
  }
}

export const webSocketService = new WebSocketService();
