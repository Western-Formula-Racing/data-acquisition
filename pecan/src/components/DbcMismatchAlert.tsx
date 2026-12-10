import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { dataStore } from "../lib/DataStore";
import { findUnknownMessages, type UnknownMessage } from "../lib/dbcMismatch";

const CHECK_EVERY_MS = 2000;
const LIST_AT_MOST = 12;

function useUnknownMessages(): UnknownMessage[] {
  const [unknown, setUnknown] = useState<UnknownMessage[]>([]);
  useEffect(() => {
    const check = () => {
      const next = findUnknownMessages(dataStore.getAllLatest());
      setUnknown((prev) =>
        prev.length === next.length && prev.every((m, i) => m.msgID === next[i].msgID) ? prev : next,
      );
    };
    check();
    const id = setInterval(check, CHECK_EVERY_MS);
    return () => clearInterval(id);
  }, []);
  return unknown;
}

/**
 * A small amber marker that stays up while messages arrive that the loaded DBC doesn't
 * have, usually because the car's firmware and the DBC are out of step. It lists them
 * when opened.
 */
export default function DbcMismatchAlert({ className = "" }: Readonly<{ className?: string }>) {
  const unknown = useUnknownMessages();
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

  if (unknown.length === 0) return null;
  const ids = unknown.slice(0, LIST_AT_MOST).map((m) => m.msgID);
  const more = unknown.length - ids.length;

  return (
    <div ref={ref} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={`${unknown.length} message ID${unknown.length === 1 ? "" : "s"} not in the loaded DBC`}
        className="flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-semibold text-amber-200 bg-amber-500/15 border-[1px] border-amber-500/40 hover:bg-amber-500/25 cursor-pointer whitespace-nowrap"
        style={{ borderRadius: 9999 }}
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span className="hidden sm:inline">DBC mismatch</span>
        <span className="tabular-nums">{unknown.length}</span>
      </button>
      {open && (
        <div className="tl-menu absolute right-0 top-full mt-1 z-40 w-72 p-3 text-xs space-y-2">
          <p className="tl-text font-semibold">
            {unknown.length} message ID{unknown.length === 1 ? " isn't" : "s aren't"} in the loaded DBC
          </p>
          <p className="font-mono tl-text break-words">
            {ids.join(", ")}
            {more > 0 && <span className="tl-muted"> and {more} more</span>}
          </p>
          <p className="tl-muted">
            They arrive, but can't be decoded, so Messages lists them as Unknown_CAN without signals. Usually the car's
            firmware and the DBC are out of step: load the matching DBC in Settings.
          </p>
          <p className="tl-muted">
            This only catches IDs the DBC lacks. An ID the DBC has but lays out differently decodes to wrong values
            without a warning.
          </p>
        </div>
      )}
    </div>
  );
}
