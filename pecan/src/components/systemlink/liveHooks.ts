import { useEffect, useRef, useState } from "react";
import type { SignalRef } from "../../lib/systemLinkConfig";
import { useLatestMessage } from "../../lib/useDataStore";

/** Nothing new for this long counts as stale. */
export const STALE_AFTER_MS = 2000;

/** A clock that ticks, for checks like "nothing has arrived for 2 s". */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/**
 * When this page last saw `value` change, by this device's clock. Samples carry the car's
 * time, which can be far from a viewer's. Null until something arrives after mounting,
 * so a sample restored from an earlier session doesn't look live.
 */
export function useReceivedAt(value: unknown): number | null {
  const initial = useRef(value);
  const [receivedAt, setReceivedAt] = useState<number | null>(null);
  useEffect(() => {
    if (value === undefined || value === initial.current) return;
    const now = Date.now();
    // Coarse on purpose: a 100 Hz message doesn't need 100 extra renders a second.
    setReceivedAt((prev) => (prev !== null && now - prev < 250 ? prev : now));
  }, [value]);
  return receivedAt;
}

export function isFresh(receivedAt: number | null, now: number): boolean {
  return receivedAt !== null && now - receivedAt <= STALE_AFTER_MS;
}

export function formatReading(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 100) return value.toFixed(0);
  if (abs >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

/** "voltage:V" → "V". The decoder already strips this, but the DBC's own list doesn't. */
export function displayUnit(unit: string | undefined): string {
  if (!unit) return "";
  const colon = unit.lastIndexOf(":");
  return colon >= 0 ? unit.slice(colon + 1) : unit;
}

export interface SignalReading {
  /** The latest decoded value, or null if none has arrived. */
  value: number | null;
  /** Something new arrived in the last couple of seconds. */
  fresh: boolean;
}

/** One signal's latest value, and whether it's still coming in. */
export function useSignalReading(signal: SignalRef): SignalReading {
  const sample = useLatestMessage(signal.msgID);
  const receivedAt = useReceivedAt(sample);
  const now = useNow(500);
  const raw = sample?.data?.[signal.signalName]?.sensorReading;
  return {
    value: typeof raw === "number" && Number.isFinite(raw) ? raw : null,
    fresh: isFresh(receivedAt, now),
  };
}
