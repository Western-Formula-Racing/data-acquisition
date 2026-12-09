import type { DbcSignalRef } from "../../utils/canProcessor";

/**
 * Signals that match every word of `query` in their name, message name or CAN ID, in hex
 * ("0x0A5", "a5") or decimal ("165"). Signals whose own name matches come first.
 */
export function searchSignals(signals: DbcSignalRef[], query: string): DbcSignalRef[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return signals;

  const ranked: { signal: DbcSignalRef; rank: number }[] = [];
  for (const signal of signals) {
    const name = signal.signalName.toLowerCase();
    const haystack = `${name} ${signal.messageName} ${signal.msgID} ${parseInt(signal.msgID, 16)}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    const rank = name.startsWith(words[0]) ? 0 : words.every((word) => name.includes(word)) ? 1 : 2;
    ranked.push({ signal, rank });
  }
  // Array sort is stable, so DBC order holds within a rank.
  return ranked.sort((a, b) => a.rank - b.rank).map((r) => r.signal);
}
