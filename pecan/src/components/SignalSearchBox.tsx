import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { DbcSignalRef } from "../utils/canProcessor";
import { sameSignal, type SignalRef } from "../lib/systemLinkConfig";
import { displayUnit } from "./systemlink/liveHooks";
import { searchSignals } from "./systemlink/signalSearch";

/** A DBC has hundreds of signals; more than this is a cue to keep typing. */
const MAX_SHOWN = 100;

const keyOf = (s: SignalRef) => `${s.msgID}|${s.signalName}`;

interface SignalSearchBoxProps {
  /** What the signal is for, e.g. "Throttle", for screen readers. */
  label: string;
  signals: DbcSignalRef[];
  onPick: (signal: DbcSignalRef) => void;
  /** Escape, or a click elsewhere. Without it the box stays and only its list closes. */
  onCancel?: () => void;
  /** Marked as chosen in the list. */
  selected?: SignalRef;
  placeholder?: string;
  autoFocus?: boolean;
  className?: string;
}

/** Searches the DBC by signal, message or CAN ID. The list shows while the box has focus. */
export default function SignalSearchBox({
  label,
  signals,
  onPick,
  onCancel,
  selected,
  placeholder = "Signal, message or CAN ID",
  autoFocus = false,
  className = "",
}: Readonly<SignalSearchBoxProps>) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [listOpen, setListOpen] = useState(autoFocus);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const matches = useMemo(() => searchSignals(signals, query), [signals, query]);
  const shown = matches.slice(0, MAX_SHOWN);

  const close = () => {
    setListOpen(false);
    setQuery("");
    onCancel?.();
  };

  useEffect(() => {
    if (!listOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  });

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (s: DbcSignalRef) => {
    onPick(s);
    setListOpen(false);
    setQuery("");
  };

  return (
    <div ref={rootRef} className={`relative min-w-0 ${className}`}>
      <div
        className={`flex items-center gap-2 h-9 px-2 bg-data-textbox-bg border-[1px] ${listOpen ? "border-blue-500" : "border-[var(--color-border-strong)]"}`}
        style={{ borderRadius: 4 }}
      >
        <Search className="w-4 h-4 shrink-0 text-[var(--color-text-secondary)] opacity-70" />
        <input
          autoFocus={autoFocus}
          role="combobox"
          aria-expanded={listOpen}
          aria-controls={listId}
          aria-label={`Search signals for ${label}`}
          aria-activedescendant={listOpen && shown[active] ? `${listId}-${active}` : undefined}
          value={query}
          placeholder={placeholder}
          className="flex-1 min-w-0 bg-transparent text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)] placeholder:opacity-60 outline-none"
          onFocus={() => setListOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            setListOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setListOpen(true);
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
              close();
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
      </div>
      {listOpen && (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={`Signals for ${label}`}
          className="absolute left-0 right-0 z-30 mt-1 max-h-64 overflow-y-auto bg-sidebar border-[1px] border-[var(--color-border-strong)] shadow-lg"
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
                aria-selected={selected ? sameSignal(s, selected) : false}
                onClick={() => choose(s)}
                onMouseEnter={() => setActive(i)}
                className={`px-2 py-1.5 cursor-pointer ${i === active ? "bg-blue-600/40" : ""}`}
              >
                <div className="text-sm text-[var(--color-text-primary)] truncate">
                  {s.signalName}
                  {unit && <span className="ml-1 opacity-60">[{unit}]</span>}
                </div>
                <div className="text-xs text-[var(--color-text-secondary)] opacity-70 truncate">
                  {s.messageName} · {s.msgID}
                </div>
              </div>
            );
          })}
          {matches.length === 0 && (
            <div className="px-2 py-2 text-sm text-[var(--color-text-secondary)]">
              {signals.length === 0 ? "No DBC loaded" : "No signals match"}
            </div>
          )}
          {matches.length > MAX_SHOWN && (
            <div className="px-2 py-1.5 text-xs text-[var(--color-text-secondary)] opacity-60">
              {matches.length - MAX_SHOWN} more. Keep typing to narrow it down.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
