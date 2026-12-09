import type { SignalAxisDef } from "../utils/canProcessor";

/**
 * How a plot's y axes are scaled.
 * - "dbc": a signal's DBC [min|max] range when that range says something about the signal.
 * - "auto": each axis fits the data on screen.
 */
export type PlotScale = "dbc" | "auto";

/** The values a signal's bits can hold, after its factor and offset. */
export function representableRange(def: SignalAxisDef | null | undefined): [number, number] | null {
  if (!def || def.length === undefined || def.factor === undefined || def.offset === undefined) return null;
  if (def.length <= 0 || def.length > 64 || def.factor === 0) return null;
  const rawLo = def.signed ? -(2 ** (def.length - 1)) : 0;
  const rawHi = def.signed ? 2 ** (def.length - 1) - 1 : 2 ** def.length - 1;
  const a = rawLo * def.factor + def.offset;
  const b = rawHi * def.factor + def.offset;
  return a < b ? [a, b] : [b, a];
}

/**
 * The fixed range to plot a signal on, or null to fit it to the data.
 *
 * DBC ranges are often just the limits of the signal's type, like -32768 to 32767 for a
 * motor speed, which would flatten the line; those are ignored. A range wider than the
 * bits can hold is cut down to what they can, so a 0-100 range on an 8-bit signal with a
 * 0.01 factor, which can only reach 2.55, is ignored too.
 */
export function signalPlotRange(
  def: SignalAxisDef | null | undefined,
  valueNames?: Record<number, string> | null
): [number, number] | null {
  const raw = representableRange(def);

  if (valueNames && Object.keys(valueNames).length > 0) {
    const values = Object.keys(valueNames).map(Number);
    let lo = Math.min(...values);
    let hi = Math.max(...values);
    if (def?.min !== undefined && def?.max !== undefined && def.min < def.max) {
      lo = Math.min(lo, def.min);
      hi = Math.max(hi, def.max);
    }
    return [lo - 0.5, hi + 0.5];
  }

  let lo = def?.min;
  let hi = def?.max;
  if (lo !== undefined && hi !== undefined && lo < hi) {
    if (raw) {
      lo = Math.max(lo, raw[0]);
      hi = Math.min(hi, raw[1]);
    }
    if (lo < hi) {
      const coversAllBits = raw !== null && (def?.length ?? 0) >= 8 && hi - lo >= 0.9 * (raw[1] - raw[0]);
      if (!coversAllBits) return [lo, hi];
    }
  }

  // Flags and small counters: what the bits can hold is a fine range.
  if (raw && (def?.length ?? 0) <= 4) return raw;
  return null;
}

export interface PlotAxis {
  /** A fixed range, or null to fit the data. */
  range: [number, number] | null;
  /** Indexes into the plot's signals. */
  signals: number[];
  /** Value names, when the axis holds one signal that has them. */
  valueNames: Record<number, string> | null;
}

export interface AxisLookup {
  def: SignalAxisDef | null;
  valueNames: Record<number, string> | null;
}

/**
 * Puts a plot's signals on y axes. Signals with the same unit and the same range share
 * an axis, so they can be compared directly; anything else, such as a motor speed in rpm
 * and a throttle from 0 to 1, gets its own, so each fills the plot's height.
 */
export function assignAxes(
  signals: Array<{ signalName: string; unit?: string }>,
  scale: PlotScale,
  lookup: (signalName: string) => AxisLookup
): { axisOf: number[]; axes: PlotAxis[] } {
  const axes: PlotAxis[] = [];
  const keys: string[] = [];
  const axisOf = signals.map((signal, idx) => {
    const { def, valueNames } = lookup(signal.signalName);
    const hasNames = !!valueNames && Object.keys(valueNames).length > 0;
    const range = scale === "dbc" || hasNames ? signalPlotRange(def, valueNames) : null;
    const unit = (signal.unit || def?.unit || "").trim();
    const key = hasNames ? `names:${signal.signalName}` : `${unit}|${range ? range.join(",") : "fit"}`;
    let axisIdx = keys.indexOf(key);
    if (axisIdx < 0) {
      axisIdx = axes.length;
      keys.push(key);
      axes.push({ range, signals: [], valueNames: hasNames ? valueNames : null });
    }
    axes[axisIdx].signals.push(idx);
    return axisIdx;
  });
  return { axisOf, axes };
}

/** A short reading for a plot header: about four significant digits. */
export function formatPlotValue(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1000) return value.toFixed(0);
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 1) return value.toFixed(2);
  if (abs === 0) return "0";
  return value.toFixed(3);
}
