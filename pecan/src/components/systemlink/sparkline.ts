/** A sparkline's points, x from 0 to 1 across its window and y from 0 (bottom) to 1 (top). */
export interface SparkPoint {
  x: number;
  y: number;
}

/**
 * Averages `samples` (oldest first) into slices `bucketMs` long, so a 100 Hz signal draws
 * as cleanly as a 1 Hz one. Slices are fixed to the clock, not to the window: once a slice
 * is complete its point never changes, and the line only slides left as time passes.
 * Each point sits at the average time of its samples, so the newest stays at the right edge.
 */
export function bucketSamples(
  samples: ReadonlyArray<{ timestamp: number; value: number }>,
  bucketMs: number,
): Array<{ t: number; value: number }> {
  if (!(bucketMs > 0)) return [];
  const out: Array<{ t: number; value: number }> = [];
  let key: number | null = null;
  let sumT = 0;
  let sumV = 0;
  let count = 0;
  const flush = () => {
    if (count > 0) out.push({ t: sumT / count, value: sumV / count });
  };
  for (const { timestamp, value } of samples) {
    if (!Number.isFinite(value) || !Number.isFinite(timestamp)) continue;
    const k = Math.floor(timestamp / bucketMs);
    if (k !== key) {
      flush();
      key = k;
      sumT = 0;
      sumV = 0;
      count = 0;
    }
    sumT += timestamp;
    sumV += value;
    count += 1;
  }
  flush();
  return out;
}

/**
 * The y range to draw: `range` if given, else the data's own, no narrower than `minSpan`.
 * A fitted range snaps out to steps of half `minSpan`, so it changes now and then rather
 * than with every new reading, which would stretch the whole line each time.
 */
export function sparkRange(values: number[], range?: [number, number], minSpan = 0): [number, number] | null {
  if (range) return range[1] > range[0] ? range : null;
  if (values.length === 0) return null;
  const dataLo = Math.min(...values);
  const dataHi = Math.max(...values);
  let lo = dataLo;
  let hi = dataHi;
  if (minSpan > 0) {
    const step = minSpan / 2;
    lo = Math.floor(dataLo / step) * step;
    hi = Math.ceil(dataHi / step) * step;
    if (hi - lo < minSpan) {
      // Widen on the side the data sits closer to, so it stays off the edges.
      const mid = (dataLo + dataHi) / 2;
      if (mid - lo < hi - mid) lo = hi - minSpan;
      else hi = lo + minSpan;
    }
  }
  if (hi <= lo) {
    lo -= 0.5;
    hi += 0.5;
  }
  return [lo, hi];
}

export function toSparkPoints(
  bucketed: Array<{ t: number; value: number }>,
  startMs: number,
  endMs: number,
  yRange: [number, number],
): SparkPoint[] {
  const [lo, hi] = yRange;
  const span = endMs - startMs;
  return bucketed.map(({ t, value }) => ({
    x: span > 0 ? (t - startMs) / span : 1,
    y: Math.min(1, Math.max(0, (value - lo) / (hi - lo))),
  }));
}
