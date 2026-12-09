import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Download, RefreshCw, RotateCcw, Upload } from "lucide-react";
import { Button } from "./Button";
import { getActiveDbcText } from "../utils/canProcessor";

/** Where a DBC came from. */
interface DbcSource {
  type: "upload" | "github" | "pi" | string;
  commit?: string;
  date?: string | null;
  message?: string;
  url?: string | null;
}

interface DbcDescription {
  name: string;
  size: number;
  sha256: string;
  messages: number | null;
  uploaded_at: string | null;
  modified_at: string;
  source?: DbcSource | null;
}

interface HistoryEntry {
  sha256: string;
  name: string | null;
  messages: number | null;
  source: DbcSource | null;
  installed_at: string;
  /** When the next version replaced it, or null for the one in use. */
  until: string | null;
}

interface DbcInfo {
  current: DbcDescription | null;
  previous: DbcDescription | null;
  history?: HistoryEntry[];
  github?: { configured: boolean; repo: string; file: string };
  max_bytes: number;
}

interface GitHubVersion {
  commit: string;
  date: string | null;
  message: string;
  url: string | null;
}

interface GitHubStatus {
  configured: boolean;
  repo: string;
  file: string;
  checked_at?: string | null;
  error?: string | null;
  latest?: GitHubVersion | null;
  current_matches?: boolean | null;
}

type Notice = { tone: "good" | "bad"; text: string };

function describeFailure(status: number, error: unknown): string {
  if (typeof error === "string" && error) return error;
  if (status === 413) return "That file is too big for a DBC.";
  if (status === 502 || status === 504) return "The base station's telemetry service isn't answering.";
  return `The base station answered ${status}.`;
}

async function postJson(url: string, init: RequestInit): Promise<void> {
  const res = await fetch(url, { method: "POST", ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(describeFailure(res.status, body?.error));
}

function countMessages(dbcText: string): number {
  return dbcText.match(/^\s*BO_\s/gm)?.length ?? 0;
}

function when(d: DbcDescription): string {
  const at = new Date(d.uploaded_at ?? d.modified_at);
  return Number.isNaN(at.getTime()) ? "" : at.toLocaleString();
}

function shortDate(iso: string | null | undefined): string {
  const at = iso ? new Date(iso) : null;
  return at && !Number.isNaN(at.getTime())
    ? at.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
    : "";
}

/** How long a version was in use, roughly. */
function formatSpan(fromIso: string, toIso: string | null, nowMs = Date.now()): string {
  const ms = (toIso ? Date.parse(toIso) : nowMs) - Date.parse(fromIso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const hours = ms / 3_600_000;
  if (hours < 1) return "under an hour";
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} days`;
}

function describeSource(source: DbcSource | null | undefined): string {
  if (!source) return "";
  if (source.type === "github") return `GitHub ${source.commit?.slice(0, 7) ?? ""}`.trim();
  if (source.type === "upload") return "Uploaded";
  if (source.type === "pi") return "Installed on the Pi";
  return "";
}

function ago(iso: string | null | undefined): string {
  const ms = iso ? Date.now() - Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.round(ms / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

/** Whether the team's newest DBC on GitHub matches the base station's, and updating to it. */
function GitHubCheck({
  api,
  current,
  busy,
  onUpdate,
}: Readonly<{
  api: string;
  current: DbcDescription | null;
  busy: boolean;
  onUpdate: (version: GitHubVersion, file: string) => void;
}>) {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const check = useCallback(
    async (refresh: boolean) => {
      setChecking(true);
      try {
        const res = await fetch(`${api}/github${refresh ? "?refresh=1" : ""}`, { cache: "no-store" });
        if (!res.ok) throw new Error(describeFailure(res.status, null));
        setStatus(await res.json());
        setFailure(null);
      } catch (error) {
        setFailure(error instanceof Error ? error.message : String(error));
      } finally {
        setChecking(false);
      }
    },
    [api]
  );

  useEffect(() => {
    void check(false);
  }, [check]);

  if (status && !status.configured) {
    return (
      <div className="text-xs text-gray-400">
        Checking GitHub for a newer team DBC needs a read-only token on the base station. See Updating the DBC in
        RPI_BASE_DEPLOY.md.
      </div>
    );
  }

  const latest = status?.latest ?? null;
  const error = failure ?? status?.error ?? null;
  const fromGitHub = current?.source?.type === "github" ? current.source : null;
  const newer =
    latest && fromGitHub?.date && latest.date ? Date.parse(latest.date) > Date.parse(fromGitHub.date) : false;
  const version = latest && (
    <>
      <span className="font-footer">{latest.commit.slice(0, 7)}</span>
      {latest.message && <> "{latest.message}"</>}
      {latest.date && <>, {shortDate(latest.date)}</>}
    </>
  );

  return (
    <div className="flex flex-col gap-2 rounded-md bg-zinc-800/70 border-[1px] border-gray-700 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-gray-400">
          Team DBC on GitHub{status ? ` · ${status.file}` : ""}
          {status?.checked_at && ` · checked ${ago(status.checked_at)}`}
        </span>
        <button
          type="button"
          onClick={() => void check(true)}
          disabled={checking}
          className="flex items-center gap-1 text-xs text-gray-300 hover:text-white cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${checking ? "animate-spin" : ""}`} /> Check again
        </button>
      </div>

      {!status && !error && <div className="text-gray-400">Checking GitHub…</div>}

      {latest && status?.current_matches && (
        <div className="text-emerald-400">This is the newest on GitHub: {version}.</div>
      )}

      {latest && status?.current_matches === false && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-amber-400">
            {newer ? "GitHub has a newer version" : "GitHub's newest is different from this one"}: {version}.
          </span>
          <Button onClick={() => onUpdate(latest, status!.file)} disabled={busy} className="gap-1.5">
            <Download className="w-4 h-4" /> Update to it
          </Button>
        </div>
      )}

      {error && <div className="text-xs text-rose-400">{latest ? `The last check failed: ${error}` : error}</div>}
    </div>
  );
}

/** Every DBC the base station has used, and when, so a log can be matched to its DBC. */
function DbcHistory({
  entries,
  dbcUrl,
  busy,
  onUse,
}: Readonly<{
  entries: HistoryEntry[];
  dbcUrl: string | null;
  busy: boolean;
  onUse: (entry: HistoryEntry) => void;
}>) {
  const [open, setOpen] = useState(false);
  const folder = dbcUrl ? dbcUrl.replace(/[^/]*$/, "") : null;

  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1 self-start text-xs text-gray-300 hover:text-white cursor-pointer"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        Version history ({entries.length})
      </button>
      {open &&
        entries.map((entry, i) => {
          const source = describeSource(entry.source);
          const span = formatSpan(entry.installed_at, entry.until);
          return (
            <div
              key={`${entry.sha256}-${entry.installed_at}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-zinc-800/70 border-[1px] border-gray-700 px-3 py-1.5 text-sm"
            >
              <div className="min-w-0">
                <div className="break-all">
                  {entry.name ?? "active.dbc"}
                  {source && <span className="ml-2 text-xs text-gray-400">{source}</span>}
                  {entry.source?.message && <span className="ml-1 text-xs text-gray-400">"{entry.source.message}"</span>}
                </div>
                <div className="text-xs text-gray-400 font-footer">
                  {entry.until === null
                    ? `In use since ${shortDate(entry.installed_at)}`
                    : `${shortDate(entry.installed_at)} to ${shortDate(entry.until)}`}
                  {span && ` · ${span}`}
                  {entry.messages !== null && ` · ${entry.messages} messages`} · {entry.sha256.slice(0, 8)}
                </div>
              </div>
              <div className="flex gap-2 shrink-0">
                {folder && (
                  <a
                    href={`${folder}history/${entry.sha256}.dbc`}
                    download={entry.name ?? "active.dbc"}
                    className="px-2 py-1 text-xs font-semibold !text-white !no-underline rounded-md bg-gray-600 hover:bg-gray-700 flex items-center gap-1"
                    title="Download this version"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </a>
                )}
                {i > 0 && (
                  <Button variant="secondary" onClick={() => onUse(entry)} disabled={busy} className="!px-2 !py-1 text-xs">
                    Use this
                  </Button>
                )}
              </div>
            </div>
          );
        })}
    </div>
  );
}

/**
 * The DBC a base station gives every device on its hotspot: which one is loaded, and
 * replacing it. Anyone on the hotspot can do this for now, so the Pi keeps the file it
 * replaced and this offers switching back.
 */
export function BaseStationDbcSettings({ api, dbcUrl }: Readonly<{ api: string; dbcUrl: string | null }>) {
  const [info, setInfo] = useState<DbcInfo | null>(null);
  const [servedMessages, setServedMessages] = useState<number | null>(null);
  const [pageIsBehind, setPageIsBehind] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`${api}/info`, { cache: "no-store" });
      if (!res.ok) throw new Error(describeFailure(res.status, null));
      const next: DbcInfo = await res.json();
      setInfo(next);
      setLoadError(null);

      if (dbcUrl && next.current) {
        const served = await fetch(dbcUrl, { cache: "no-store" });
        if (served.ok) {
          const text = await served.text();
          setServedMessages(countMessages(text));
          setPageIsBehind(text !== getActiveDbcText());
        }
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [api, dbcUrl]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const reloadSoon = (text: string) => {
    setNotice({ tone: "good", text: `${text} Reloading…` });
    setTimeout(() => globalThis.location.reload(), 700);
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (info && file.size > info.max_bytes) {
      setNotice({ tone: "bad", text: "That file is too big for a DBC." });
      return;
    }
    if (!globalThis.confirm(`Replace the DBC for every device on this base station with ${file.name}?`)) return;

    setBusy(true);
    setNotice(null);
    try {
      await postJson(`${api}/upload?name=${encodeURIComponent(file.name)}`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: file,
      });
      reloadSoon(`Loaded ${file.name}.`);
    } catch (error) {
      setNotice({ tone: "bad", text: error instanceof Error ? error.message : String(error) });
      setBusy(false);
    }
  };

  const runChange = async (url: string, done: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await postJson(url, {});
      reloadSoon(done);
    } catch (error) {
      setNotice({ tone: "bad", text: error instanceof Error ? error.message : String(error) });
      setBusy(false);
    }
  };

  const handleGitHubUpdate = (version: GitHubVersion, file: string) => {
    const label = `${file} from GitHub (${version.commit.slice(0, 7)})`;
    if (!globalThis.confirm(`Replace the DBC for every device on this base station with ${label}?`)) return;
    void runChange(`${api}/github-update?commit=${version.commit}`, `Loaded ${label}.`);
  };

  const handleUse = (entry: HistoryEntry) => {
    const label = `${entry.name ?? "active.dbc"} from ${shortDate(entry.installed_at)}`;
    if (!globalThis.confirm(`Switch every device on this base station to ${label}?`)) return;
    void runChange(`${api}/use?sha256=${entry.sha256}`, `Switched to ${label}.`);
  };

  const handleRestore = async () => {
    if (!info?.previous) return;
    if (!globalThis.confirm(`Switch every device on this base station to the previous DBC, ${info.previous.name}?`)) return;

    setBusy(true);
    setNotice(null);
    try {
      await postJson(`${api}/restore`, {});
      reloadSoon(`Switched to ${info.previous.name}.`);
    } catch (error) {
      setNotice({ tone: "bad", text: error instanceof Error ? error.message : String(error) });
      setBusy(false);
    }
  };

  const current = info?.current ?? null;
  const messages = current?.messages ?? servedMessages;

  return (
    <div className="flex flex-col w-full rounded-lg text-white bg-option gap-3 px-4 py-3">
      <div className="flex flex-col">
        <span className="text-sm font-medium">Base Station DBC</span>
        <span className="text-xs text-gray-400">
          Every device on this hotspot decodes with it. Anyone on the hotspot can change it.
        </span>
      </div>

      {loadError ? (
        <p className="text-sm text-rose-400">Couldn't read the base station's DBC: {loadError}</p>
      ) : !info ? (
        <p className="text-sm text-gray-400">Checking…</p>
      ) : current ? (
        <div className="rounded-md bg-zinc-800/70 border-[1px] border-gray-700 px-3 py-2 text-sm">
          <div className="font-semibold break-all">{current.name}</div>
          <div className="text-xs text-gray-400 font-footer mt-0.5">
            {messages !== null && `${messages} messages · `}
            {(current.size / 1024).toFixed(1)} KB · {when(current)} · {current.sha256.slice(0, 8)}
          </div>
          {current.source?.type === "github" && (
            <div className="text-xs text-gray-400 mt-0.5 break-all">
              From GitHub: <span className="font-footer">{current.source.commit?.slice(0, 7)}</span>
              {current.source.message && ` "${current.source.message}"`}
              {current.source.date && `, ${shortDate(current.source.date)}`}
            </div>
          )}
          {info.previous && (
            <div className="text-xs text-gray-400 font-footer mt-1.5 break-all">
              Previous: {info.previous.name} · {when(info.previous)}
            </div>
          )}
        </div>
      ) : (
        <p className="text-sm text-amber-400">
          The base station has no DBC, so signal names and values may be wrong. Upload the car's DBC.
        </p>
      )}

      {pageIsBehind && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-amber-400">
          <span>This page is still using a different DBC.</span>
          <Button variant="secondary" onClick={() => globalThis.location.reload()}>
            Reload
          </Button>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <input id="base-dbc-upload" className="sr-only" type="file" accept=".dbc" onChange={handleFile} disabled={busy} />
        {/* Bootstrap makes labels inline-block, which would stack the icon above the text. */}
        <Button
          as="label"
          htmlFor="base-dbc-upload"
          className={`gap-1.5 m-0 ${busy ? "opacity-50 pointer-events-none" : ""}`}
          style={{ display: "inline-flex" }}
        >
          <Upload className="w-4 h-4" /> Upload DBC
        </Button>
        {current && dbcUrl && (
          <a
            href={dbcUrl}
            download={current.name}
            className="px-4 py-1.5 gap-1.5 text-sm font-semibold !text-white !no-underline rounded-md bg-gray-600 hover:bg-gray-700 shadow-sm flex items-center"
          >
            <Download className="w-4 h-4" /> Download
          </a>
        )}
        {info?.previous && (
          <Button variant="secondary" onClick={handleRestore} disabled={busy} className="gap-1.5">
            <RotateCcw className="w-4 h-4" /> Switch to previous
          </Button>
        )}
      </div>

      {info?.github && <GitHubCheck api={api} current={current} busy={busy} onUpdate={handleGitHubUpdate} />}

      {info?.history && info.history.length > 0 && (
        <DbcHistory entries={info.history} dbcUrl={dbcUrl} busy={busy} onUse={handleUse} />
      )}

      {notice && (
        <p className={`text-sm ${notice.tone === "good" ? "text-emerald-400" : "text-rose-400"}`}>{notice.text}</p>
      )}
    </div>
  );
}
