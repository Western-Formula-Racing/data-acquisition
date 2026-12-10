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

/** How a signal's readings are written in a plot's header. */
export interface ValueFormat {
  decimals: number;
  /** Characters to reserve, sign included, so the text doesn't shift as the value changes. */
  widthCh: number;
}

const MAX_DECIMALS = 3;
const MAX_WIDTH_CH = 9;

/**
 * One number of decimals per signal, from its DBC factor: a 0.01 factor gives 2, a factor
 * of 1 gives none. Changing decimals with the value made the text jump, worst around 0.
 * The width covers the signal's range, so a minus sign has room too.
 */
export function signalValueFormat(def: SignalAxisDef | null | undefined): ValueFormat {
  let decimals = 2;
  if (def?.factor !== undefined && def.factor !== 0) {
    const factor = Math.abs(def.factor);
    decimals = factor >= 1 ? 0 : Math.min(MAX_DECIMALS, Math.ceil(-Math.log10(factor) - 1e-9));
  }
  let bounds: [number, number] | null = null;
  if (def?.min !== undefined && def?.max !== undefined && def.min < def.max) bounds = [def.min, def.max];
  else bounds = representableRange(def);
  const widthCh = bounds
    ? Math.min(MAX_WIDTH_CH, Math.max(...bounds.map((b) => formatPlotValue(b, decimals).length)))
    : 7;
  return { decimals, widthCh };
}

export function formatPlotValue(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return "—";
  const text = value.toFixed(decimals);
  // toFixed keeps the sign of a tiny negative value: "-0.00".
  return /^-0\.?0*$/.test(text) ? text.slice(1) : text;
}

/** Where one y axis sits. */
export interface AxisPlacement {
  side: "left" | "right";
  /** Across the plot, 0 to 1, for an axis outside another. Null sits on the plot's edge. */
  position: number | null;
  visible: boolean;
}

export interface AxesLayout {
  marginLeftPx: number;
  marginRightPx: number;
  /** The x axis's share of the width between the margins, leaving room for the outer axes. */
  domain: [number, number];
  placements: AxisPlacement[];
}

/**
 * Puts y axes on alternate sides, the first on the left, each new one outside the last.
 * An axis's tick labels need `widthsPx[i]`. Axes that would leave the lines less than
 * `minDataFraction` of the width stay hidden, though hovering still gives their values.
 */
export function placeAxes(widthsPx: number[], plotWidthPx: number, minDataFraction = 0.5, bareMarginPx = 10): AxesLayout {
  let shown = Math.min(widthsPx.length, 2);
  let used = widthsPx.slice(0, shown).reduce((a, b) => a + b, 0);
  while (shown < widthsPx.length && used + widthsPx[shown] <= plotWidthPx * (1 - minDataFraction)) {
    used += widthsPx[shown];
    shown++;
  }
  const left: number[] = [];
  const right: number[] = [];
  for (let i = 0; i < shown; i++) (i % 2 === 0 ? left : right).push(i);

  const sumOf = (ids: number[]) => ids.reduce((a, i) => a + widthsPx[i], 0);
  // The outermost axis on each side has its labels in the margin; the rest are inside it.
  const marginLeftPx = left.length > 0 ? widthsPx[left[left.length - 1]] : bareMarginPx;
  const marginRightPx = right.length > 0 ? widthsPx[right[right.length - 1]] : bareMarginPx;
  const innerPx = Math.max(1, plotWidthPx - marginLeftPx - marginRightPx);
  const innerLeftPx = sumOf(left.slice(0, -1));
  const innerRightPx = sumOf(right.slice(0, -1));
  const domain: [number, number] = [innerLeftPx / innerPx, 1 - innerRightPx / innerPx];

  const placements: AxisPlacement[] = widthsPx.map((_, i) => ({
    side: i % 2 === 0 ? "left" : "right",
    position: null,
    visible: i < shown,
  }));
  left.forEach((axis, k) => {
    if (k > 0) placements[axis].position = (innerLeftPx - sumOf(left.slice(0, k))) / innerPx;
  });
  right.forEach((axis, k) => {
    if (k > 0) placements[axis].position = (innerPx - innerRightPx + sumOf(right.slice(0, k))) / innerPx;
  });
  return { marginLeftPx, marginRightPx, domain, placements };
}
