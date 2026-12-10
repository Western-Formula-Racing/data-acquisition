import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { dataStore } from "../lib/DataStore";
import {
  findMissingMessages,
  findUnknownMessages,
  type MissingMessage,
  type UnknownMessage,
} from "../lib/dbcMismatch";
import { getActiveDbcMessages } from "../utils/canProcessor";

const CHECK_EVERY_MS = 2000;
const LIST_AT_MOST = 12;

interface Mismatch {
  unknown: UnknownMessage[];
  missing: MissingMessage[];
}

const sameIds = (a: { msgID: string }[], b: { msgID: string }[]) =>
  a.length === b.length && a.every((m, i) => m.msgID === b[i].msgID);

function useDbcMismatch(): Mismatch {
  const [mismatch, setMismatch] = useState<Mismatch>({ unknown: [], missing: [] });
  useEffect(() => {
    const check = () => {
      const latest = dataStore.getAllLatest();
      const unknown = findUnknownMessages(latest);
      const missing = findMissingMessages(getActiveDbcMessages(), latest, dataStore.getStats().oldestSample);
      setMismatch((prev) =>
        sameIds(prev.unknown, unknown) && sameIds(prev.missing, missing) ? prev : { unknown, missing },
      );
    };
    check();
    const id = setInterval(check, CHECK_EVERY_MS);
    return () => clearInterval(id);
  }, []);
  return mismatch;
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Missing messages grouped by the node that should send them. */
function bySender(missing: MissingMessage[]): [string, MissingMessage[]][] {
  const groups = new Map<string, MissingMessage[]>();
  for (const m of missing) groups.set(m.sender, [...(groups.get(m.sender) ?? []), m]);
  return [...groups];
}

/**
 * A small amber marker that stays up while the loaded DBC and the car disagree: messages
 * arrive that it doesn't have, or a node that's sending skips some the DBC says it sends.
 * Usually the car's firmware and the DBC are out of step. It lists them when opened.
 */
export default function DbcMismatchAlert({ className = "" }: Readonly<{ className?: string }>) {
  const { unknown, missing } = useDbcMismatch();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  const total = unknown.length + missing.length;
  if (total === 0) return null;
  const unknownIds = unknown.slice(0, LIST_AT_MOST).map((m) => m.msgID);
  const title = [
    unknown.length > 0 && `${plural(unknown.length, "message", "messages")} not in the loaded DBC`,
    missing.length > 0 && `${plural(missing.length, "message", "messages")} in it that aren't arriving`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <div ref={ref} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={title}
        className="flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-semibold text-amber-200 bg-amber-500/15 border-[1px] border-amber-500/40 hover:bg-amber-500/25 cursor-pointer whitespace-nowrap"
        style={{ borderRadius: 9999 }}
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span className="hidden sm:inline">DBC mismatch</span>
        <span className="tabular-nums">{total}</span>
      </button>
      {open && (
        <div className="tl-menu absolute right-0 top-full mt-1 z-40 w-80 max-w-[calc(100vw-1.5rem)] max-h-[70vh] overflow-y-auto p-3 text-xs space-y-3">
          <p className="tl-text font-semibold">The loaded DBC doesn't match what the car sends</p>

          {unknown.length > 0 && (
            <div className="space-y-1">
              <p className="tl-muted">
                Arriving, not in the DBC ({unknown.length}). Messages lists them as Unknown_CAN, with no signals.
              </p>
              <p className="font-mono tl-text break-words">
                {unknownIds.join(", ")}
                {unknown.length > unknownIds.length && (
                  <span className="tl-muted"> and {unknown.length - unknownIds.length} more</span>
                )}
              </p>
            </div>
          )}

          {missing.length > 0 && (
            <div className="space-y-1">
              <p className="tl-muted">
                In the DBC, never arrived ({missing.length}), though other messages from the same sender do.
              </p>
              {bySender(missing).map(([sender, messages]) => (
                <div key={sender}>
                  <p className="tl-text font-semibold">{sender}</p>
                  <ul className="font-mono tl-text" style={{ paddingLeft: 0, marginBottom: 0, listStyle: "none" }}>
                    {messages.slice(0, LIST_AT_MOST).map((m) => (
                      <li key={m.msgID} className="truncate" title={m.messageName}>
                        {m.msgID} <span className="tl-muted">{m.messageName}</span>
                      </li>
                    ))}
                    {messages.length > LIST_AT_MOST && (
                      <li className="tl-muted">and {messages.length - LIST_AT_MOST} more</li>
                    )}
                  </ul>
                </div>
              ))}
            </div>
          )}

          <p className="tl-muted">
            Usually the car's firmware and the DBC are out of step: load the matching DBC in Settings. A message the
            DBC gives a cycle time of 0 is taken as sent on request, and never counts as missing.
          </p>
          <p className="tl-muted">
            Neither check catches a message both have but lay out differently. It decodes to wrong values without a
            warning.
          </p>
        </div>
      )}
    </div>
  );
}
