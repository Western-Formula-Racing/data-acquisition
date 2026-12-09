import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import type { DbcSignalRef } from "../../utils/canProcessor";
import { sameSignal, type SignalRef } from "../../lib/systemLinkConfig";
import { displayUnit } from "./liveHooks";
import { searchSignals } from "./signalSearch";

/** A DBC has hundreds of signals; more than this is a cue to keep typing. */
const MAX_SHOWN = 100;

const keyOf = (s: SignalRef) => `${s.msgID}|${s.signalName}`;

interface SignalPickerProps {
  /** What the signal is for, e.g. "Throttle", for screen readers. */
  label: string;
  value: SignalRef;
  signals: DbcSignalRef[];
  onChange: (next: SignalRef) => void;
}

/** Shows the chosen signal; click it to search the DBC by signal, message or CAN ID. */
export default function SignalPicker({ label, value, signals, onChange }: Readonly<SignalPickerProps>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const current = signals.find((s) => sameSignal(s, value));
  const matches = useMemo(() => searchSignals(signals, query), [signals, query]);
  const shown = matches.slice(0, MAX_SHOWN);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (s: DbcSignalRef) => {
    onChange({ msgID: s.msgID, signalName: s.signalName });
    setOpen(false);
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => {
          setQuery("");
          setActive(0);
          setOpen(true);
        }}
        aria-label={`${label}: ${value.signalName}. Change`}
        className="flex items-center justify-between gap-2 w-full md:w-80 min-w-0 h-9 px-2 text-left text-sm text-white bg-zinc-800 border-[1px] border-gray-600 hover:border-gray-400 cursor-pointer"
        style={{ borderRadius: 4 }}
      >
        <span className="truncate">
          {value.signalName}
          <span className={`ml-2 text-xs ${current ? "text-gray-400" : "text-amber-400"}`}>
            {current ? current.messageName : "not in the loaded DBC"}
          </span>
        </span>
        <ChevronDown className="w-4 h-4 shrink-0 text-gray-400" />
      </button>
    );
  }

  return (
    <div ref={rootRef} className="w-full md:w-80 min-w-0">
      <div className="flex items-center gap-2 h-9 px-2 bg-zinc-800 border-[1px] border-blue-500" style={{ borderRadius: 4 }}>
        <Search className="w-4 h-4 shrink-0 text-gray-400" />
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-label={`Search signals for ${label}`}
          aria-activedescendant={shown[active] ? `${listId}-${active}` : undefined}
          value={query}
          placeholder="Signal, message or CAN ID"
          className="flex-1 min-w-0 bg-transparent text-sm text-white outline-none"
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((i) => Math.min(i + 1, shown.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (shown[active]) choose(shown[active]);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            }
          }}
        />
      </div>
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={`Signals for ${label}`}
        className="mt-1 max-h-64 overflow-y-auto bg-zinc-900 border-[1px] border-gray-700"
        style={{ borderRadius: 4 }}
      >
        {shown.map((s, i) => {
          const unit = displayUnit(s.unit);
          return (
            <div
              key={keyOf(s)}
              id={`${listId}-${i}`}
              data-index={i}
              role="option"
              aria-selected={sameSignal(s, value)}
              onClick={() => choose(s)}
              onMouseEnter={() => setActive(i)}
              className={`px-2 py-1.5 cursor-pointer ${i === active ? "bg-blue-600/40" : ""}`}
            >
              <div className="text-sm text-white truncate">
                {s.signalName}
                {unit && <span className="ml-1 text-gray-400">[{unit}]</span>}
              </div>
              <div className="text-xs text-gray-400 truncate">
                {s.messageName} · {s.msgID}
              </div>
            </div>
          );
        })}
        {matches.length === 0 && <div className="px-2 py-2 text-sm text-gray-400">No signals match</div>}
        {matches.length > MAX_SHOWN && (
          <div className="px-2 py-1.5 text-xs text-gray-500">
            {matches.length - MAX_SHOWN} more. Keep typing to narrow it down.
          </div>
        )}
      </div>
    </div>
  );
}
