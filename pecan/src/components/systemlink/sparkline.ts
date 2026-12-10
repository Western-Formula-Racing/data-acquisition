/** A sparkline's points, x from 0 to 1 across its window and y from 0 (bottom) to 1 (top). */
export interface SparkPoint {
  x: number;
  y: number;
}

/**
 * Averages `samples` into `buckets` slices of the window, so a 100 Hz signal draws as
 * smoothly as a 1 Hz one. Empty slices are skipped, so a gap draws as a straight line.
 */
export function bucketSamples(
  samples: ReadonlyArray<{ timestamp: number; value: number }>,
  startMs: number,
  endMs: number,
  buckets: number,
): Array<{ t: number; value: number }> {
  const span = endMs - startMs;
  if (span <= 0 || buckets <= 0) return [];
  const sums = new Array<number>(buckets).fill(0);
  const counts = new Array<number>(buckets).fill(0);
  for (const { timestamp, value } of samples) {
    if (timestamp < startMs || timestamp > endMs || !Number.isFinite(value)) continue;
    const i = Math.min(buckets - 1, Math.floor(((timestamp - startMs) / span) * buckets));
    sums[i] += value;
    counts[i] += 1;
  }
  const out: Array<{ t: number; value: number }> = [];
  for (let i = 0; i < buckets; i++) {
    if (counts[i] > 0) out.push({ t: startMs + ((i + 0.5) / buckets) * span, value: sums[i] / counts[i] });
  }
  return out;
}

/**
 * The y range to draw: `range` if given, else the data's own, widened to at least
 * `minSpan` around its middle so a steady reading's noise stays flat.
 */
export function sparkRange(values: number[], range?: [number, number], minSpan = 0): [number, number] | null {
  if (range) return range[1] > range[0] ? range : null;
  if (values.length === 0) return null;
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  const span = Math.max(hi - lo, minSpan, 1e-9);
  const mid = (lo + hi) / 2;
  lo = mid - span / 2;
  hi = mid + span / 2;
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
