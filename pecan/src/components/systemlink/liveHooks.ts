import { useEffect, useRef, useState } from "react";
import { sameSignal, toFraction, type SignalRef } from "../../lib/systemLinkConfig";
import { useLatestMessage } from "../../lib/useDataStore";
import { getValueDefs, type DbcSignalRef } from "../../utils/canProcessor";
import { dataStore } from "../../lib/DataStore";
import { getAccumulatorLayout } from "../accumulator/AccumulatorTypes";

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

/** A pedal reading as a fraction of travel, for its bar, plus a tooltip. */
export function usePedal(signal: SignalRef, fullScale: number | null, signals: DbcSignalRef[]) {
  const reading = useSignalReading(signal);
  const dbc = signals.find((s) => sameSignal(s, signal));
  const toPedalFraction = (value: number) => toFraction(value, dbc?.min, dbc?.max, fullScale);
  const fraction = reading.value === null ? null : toPedalFraction(reading.value);
  const title = !dbc
    ? `${signal.signalName} isn't in the loaded DBC`
    : fraction === null
      ? `${signal.signalName}: no data yet`
      : `${signal.signalName}: ${Math.round(fraction * 100)}%`;
  return { fraction, fresh: reading.fresh, title, toPedalFraction };
}

/**
 * Below this the DC bus counts as off: 60 V is where FSAE rules start calling it high
 * voltage. The inverter's bus voltage reads near 0 whenever the accumulator is
 * disconnected, which looks alarming as a number.
 */
export const HV_ON_V = 60;

/** The VCU's state machine, which the team DBC names (START, PRECHARGE_OK, DRIVE...). */
export const VCU_STATE_SIGNAL: SignalRef = { msgID: "0x7D2", signalName: "State" };

/** The VCU state's name, or null if it isn't coming in or the DBC doesn't name it. */
export function useVcuStateName(signals: DbcSignalRef[]): string | null {
  const reading = useSignalReading(VCU_STATE_SIGNAL);
  if (reading.value === null || !reading.fresh || !signals.some((s) => sameSignal(s, VCU_STATE_SIGNAL))) return null;
  return getValueDefs(VCU_STATE_SIGNAL.signalName)?.[reading.value] ?? null;
}

/** The car Pi's CPU temperature, which the base passes on as PECAN's __car_pi__ row. */
export const CAR_PI_TEMP_SIGNAL: SignalRef = { msgID: "__car_pi__", signalName: "cpu_temp" };
/** The Pi 4 starts slowing itself down at 80 °C. */
export const CAR_PI_HOT_C = 80;
export const CAR_PI_WARM_C = 70;

/** Thermistor messages come round every second or two, so give them longer than other signals. */
const TEMPS_STALE_AFTER_MS = 10_000;

export interface TempSummary {
  min: number | null;
  max: number | null;
  avg: number | null;
  /** How many thermistors went into the average. */
  count: number;
}

/**
 * Min, max and average of the latest thermistor readings. Thermistor messages come round
 * slowly, so readings within `staleMs` of the newest one count as current.
 */
export function summarizeTemps(readings: ReadonlyArray<{ value: number; timestamp: number }>, staleMs = 30_000): TempSummary {
  const valid = readings.filter((r) => Number.isFinite(r.value));
  if (valid.length === 0) return { min: null, max: null, avg: null, count: 0 };
  const newest = Math.max(...valid.map((r) => r.timestamp));
  const current = valid.filter((r) => newest - r.timestamp <= staleMs).map((r) => r.value);
  return {
    min: Math.min(...current),
    max: Math.max(...current),
    avg: current.reduce((a, b) => a + b, 0) / current.length,
    count: current.length,
  };
}

/**
 * The accumulator's temperatures, from the thermistors the DBC names. Min and max come
 * from the BMS's own MinTemp/MaxTemp where it sends them, since that's what it acts on.
 */
export function useAccumulatorTemps(): TempSummary & { maxSignal: SignalRef | null; fresh: boolean } {
  const now = useNow(1000);
  const layout = getAccumulatorLayout();
  const readings: Array<{ value: number; timestamp: number }> = [];
  for (const module of layout.modules) {
    for (const therm of module.thermistors) {
      if (!therm) continue;
      const sample = dataStore.getLatest(therm.msgId);
      const value = sample?.data?.[therm.signalName]?.sensorReading;
      if (sample && typeof value === "number") readings.push({ value, timestamp: sample.timestamp });
    }
  }
  const summary = summarizeTemps(readings);
  const packReading = (loc: { msgId: string; signalName: string } | null) => {
    if (!loc) return null;
    const sample = dataStore.getLatest(loc.msgId);
    const value = sample?.data?.[loc.signalName]?.sensorReading;
    return sample && typeof value === "number" ? { value, receivedAt: sample.timestamp } : null;
  };
  const packMax = packReading(layout.packMaxTemp);
  const packMin = packReading(layout.packMinTemp);
  const newest = Math.max(
    ...readings.map((r) => r.timestamp),
    packMax?.receivedAt ?? -Infinity,
    packMin?.receivedAt ?? -Infinity,
  );
  // Samples carry the car's clock, so freshness is when this page saw something new.
  const receivedAt = useReceivedAt(Number.isFinite(newest) ? newest : undefined);
  const fresh = receivedAt !== null && now - receivedAt <= TEMPS_STALE_AFTER_MS;
  return {
    ...summary,
    max: packMax?.value ?? summary.max,
    min: packMin?.value ?? summary.min,
    maxSignal: packMax && layout.packMaxTemp ? { msgID: layout.packMaxTemp.msgId, signalName: layout.packMaxTemp.signalName } : null,
    fresh,
  };
}
