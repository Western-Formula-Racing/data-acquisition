import { useCallback, useEffect, useState } from "react";
import { Download, RotateCcw, Upload } from "lucide-react";
import { Button } from "./Button";
import { getActiveDbcText } from "../utils/canProcessor";

interface DbcDescription {
  name: string;
  size: number;
  sha256: string;
  messages: number | null;
  uploaded_at: string | null;
  modified_at: string;
}

interface DbcInfo {
  current: DbcDescription | null;
  previous: DbcDescription | null;
  max_bytes: number;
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

      {notice && (
        <p className={`text-sm ${notice.tone === "good" ? "text-emerald-400" : "text-rose-400"}`}>{notice.text}</p>
      )}
    </div>
  );
}
