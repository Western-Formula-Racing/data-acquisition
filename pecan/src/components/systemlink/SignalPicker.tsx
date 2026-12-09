import { useState } from "react";
import { ChevronDown } from "lucide-react";
import type { DbcSignalRef } from "../../utils/canProcessor";
import { sameSignal, type SignalRef } from "../../lib/systemLinkConfig";
import SignalSearchBox from "../SignalSearchBox";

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
  const current = signals.find((s) => sameSignal(s, value));

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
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
    <SignalSearchBox
      autoFocus
      label={label}
      signals={signals}
      selected={value}
      className="w-full md:w-80"
      onPick={(s) => {
        onChange({ msgID: s.msgID, signalName: s.signalName });
        setOpen(false);
      }}
      onCancel={() => setOpen(false)}
    />
  );
}
