import { webSocketService } from './WebSocketService';
import { dataStore } from '../lib/DataStore';
import { formatCanId } from '../utils/canProcessor';

// Synthetic message IDs for non-CAN diagnostic data
export const DIAG_MSG_IDS = {
  SYSTEM_STATS: '__system_stats__',
  LINK_PING: '__link_ping__',
  LINK_THROUGHPUT: '__link_throughput__',
  LINK_RADIO: '__link_radio__',
  CAR_LINK: '__car_link__',
  CAR_PI: '__car_pi__',
  HEARTBEAT: '__heartbeat__',
} as const;

// CAN IDs of heartbeat frames that indicate the link is alive, not real telemetry.
const UTS_HEARTBEAT_CAN_ID = 1999; // 0x7CF, timestamp sync injected by car Pi
const RELAY_HEARTBEAT_CAN_ID = 0x7FD; // Flight Recorder live relay heartbeat

class TelemetryHandler {
  private isInitialized = false;

  initialize() {
    if (this.isInitialized) return;

    // Listen for CAN messages
    webSocketService.on('decoded', (decoded: any) => {
      // Respect ingestion suppression from SerialService
      if (webSocketService.isIngestionSuppressed()) {
        const count = webSocketService.getMessageCount();
        if (count % 100 === 0) {
          console.log(`[TelemetryHandler] Suppressing ingestion (Local Connection Active)`);
        }
        return;
      }

      const messages = Array.isArray(decoded) ? decoded : [decoded];
      const batch: Array<{
        msgID: string;
        messageName: string;
        data: Record<string, { sensorReading: number; unit: string }>;
        rawData: string;
        timestamp: number;
      }> = [];

      for (const msg of messages) {
        if (!msg?.signals) continue;

        if (msg.canId === UTS_HEARTBEAT_CAN_ID || msg.canId === RELAY_HEARTBEAT_CAN_ID) {
          batch.push({
            msgID: DIAG_MSG_IDS.HEARTBEAT,
            messageName: 'Heartbeat',
            data: {},
            rawData: msg.rawData,
            timestamp: msg.time || Date.now(),
          });
          continue;
        }

        const hexId = formatCanId(msg.canId);
        batch.push({
          msgID: hexId,
          messageName: msg.messageName || `CAN_${hexId}`,
          data: msg.signals,
          rawData: msg.rawData,
          timestamp: msg.time || Date.now(),
        });
      }

      if (batch.length === 1) {
        dataStore.ingestMessage(batch[0]);
      } else if (batch.length > 1) {
        if (typeof dataStore.ingestMessagesBatch === 'function') {
          dataStore.ingestMessagesBatch(batch);
        } else {
          batch.forEach((sample) => dataStore.ingestMessage(sample));
        }
      }
    });

    // Listen for named diagnostic events (type field set by UTS/bridge)
    // This is more reliable than 'raw' because WebSocketService routes by type first.
    for (const eventType of ['system_stats', 'ping', 'throughput', 'radio'] as const) {
      webSocketService.on(eventType, (messageData: any) => {
        if (webSocketService.isIngestionSuppressed()) return;
        this.handleDiagnosticMessage(messageData);
      });
    }

    this.isInitialized = true;
    console.log('[TelemetryHandler] Initialized');
  }

  private handleDiagnosticMessage(msg: any): boolean {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;

    // system_stats: {"received": N, "missing": N, "recovered": N, "car_alive"?: bool}
    if ('received' in msg && 'missing' in msg && 'recovered' in msg && !('canId' in msg)) {
      const ts = Date.now();
      const hasCarAlive = typeof msg.car_alive === 'boolean';
      dataStore.ingestMessage({
        msgID: DIAG_MSG_IDS.SYSTEM_STATS,
        messageName: 'System Stats',
        data: {
          received: { sensorReading: Number(msg.received), unit: 'pkt/s' },
          missing: { sensorReading: Number(msg.missing), unit: 'pkt/s' },
          recovered: { sensorReading: Number(msg.recovered), unit: 'pkt/s' },
          ...(hasCarAlive ? { car_alive: { sensorReading: msg.car_alive ? 1 : 0, unit: '' } } : {}),
        },
        rawData: '',
        timestamp: ts,
      });
      // The car Pi's heartbeat comes about every 3 s, so an idle car often has 0 packets
      // in a second. car_alive covers the last 5 s. Older bases only send the count.
      const carPktRate = Number(msg.received);
      const linked = hasCarAlive ? msg.car_alive === true : carPktRate > 0;
      dataStore.ingestMessage({
        msgID: DIAG_MSG_IDS.CAR_LINK,
        messageName: 'Car Link',
        data: {
          linked: { sensorReading: linked ? 1 : 0, unit: linked ? '✓ LINKED' : '✗ NO SIGNAL' },
          pkt_rate: { sensorReading: carPktRate, unit: 'pkt/s' },
        },
        rawData: '',
        timestamp: ts,
      });
      // The car Pi's own readings, sent by the car in its stream. null when stale or absent.
      const carPi = msg.car_pi;
      if (carPi && typeof carPi === 'object' && typeof carPi.cpu_temp_c === 'number') {
        dataStore.ingestMessage({
          msgID: DIAG_MSG_IDS.CAR_PI,
          messageName: 'Car Pi',
          data: { cpu_temp: { sensorReading: carPi.cpu_temp_c, unit: '°C' } },
          rawData: '',
          timestamp: ts,
        });
      }
      return true;
    }

    // link_diagnostics: {"type": "ping"|"throughput"|"radio", ...}
    if (msg.type === 'ping' || msg.type === 'throughput' || msg.type === 'radio') {
      const ts = typeof msg.ts === 'number' ? msg.ts : Date.now();

      if (msg.type === 'ping') {
        dataStore.ingestMessage({
          msgID: DIAG_MSG_IDS.LINK_PING,
          messageName: 'Link Ping',
          data: {
            rtt_ms: { sensorReading: msg.rtt_ms != null ? Number(msg.rtt_ms) : -1, unit: 'ms' },
          },
          rawData: '',
          timestamp: ts,
        });
        return true;
      }

      if (msg.type === 'throughput') {
        dataStore.ingestMessage({
          msgID: DIAG_MSG_IDS.LINK_THROUGHPUT,
          messageName: 'Link Throughput',
          data: {
            mbps: { sensorReading: msg.mbps != null ? Number(msg.mbps) : -1, unit: 'Mbps' },
            loss_pct: { sensorReading: Number(msg.loss_pct ?? 0), unit: '%' },
            sent: { sensorReading: Number(msg.sent ?? 0), unit: 'pkt' },
            received: { sensorReading: Number(msg.received ?? 0), unit: 'pkt' },
          },
          rawData: '',
          timestamp: ts,
        });
        return true;
      }

      if (msg.type === 'radio') {
        dataStore.ingestMessage({
          msgID: DIAG_MSG_IDS.LINK_RADIO,
          messageName: 'Radio Stats',
          data: {
            rssi_dbm: { sensorReading: Number(msg.rssi_dbm ?? 0), unit: 'dBm' },
            tx_mbps: { sensorReading: Number(msg.tx_mbps ?? 0), unit: 'Mbps' },
            rx_mbps: { sensorReading: Number(msg.rx_mbps ?? 0), unit: 'Mbps' },
            ccq_pct: { sensorReading: Number(msg.ccq_pct ?? 0), unit: '%' },
            error: { sensorReading: msg.error ? 1 : 0, unit: '' },
          },
          rawData: typeof msg.error === 'string' ? msg.error : '',
          timestamp: ts,
        });
        return true;
      }
    }

    return false;
  }
}

export const telemetryHandler = new TelemetryHandler();
