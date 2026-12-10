import { dataStore } from "../../lib/DataStore";
import type { SignalRef } from "../../lib/systemLinkConfig";
import { useNow } from "./liveHooks";
import { bucketSamples, sparkRange, toSparkPoints } from "./sparkline";

export interface SparkSeries {
  signal: SignalRef;
  color: string;
  /** Turns a reading into what's drawn, e.g. motor rpm into km/h. Null leaves the point out. */
  transform?: (value: number) => number | null;
  /** A fixed y range. Without one the line fits its data. */
  range?: [number, number];
  /** When fitting, the smallest y span, so a steady reading's noise stays flat. */
  minSpan?: number;
}

const DEFAULT_WINDOW_MS = 20_000;
const BUCKETS = 60;
/** Room above and below the line, in the 0-100 drawing box, so a flat line at the top isn't clipped. */
const PAD = 6;

/**
 * The last few seconds of one or more signals, as thin lines. The window ends at the
 * newest sample rather than this device's clock, which can be far from the car's.
 * Lines sharing one box are drawn on their own scales.
 */
export default function Sparkline({
  series,
  windowMs = DEFAULT_WINDOW_MS,
  className = "",
}: Readonly<{ series: SparkSeries[]; windowMs?: number; className?: string }>) {
  useNow(250);

  const ends = series
    .map((s) => dataStore.getLatest(s.signal.msgID)?.timestamp)
    .filter((t): t is number => typeof t === "number");
  const endMs = ends.length > 0 ? Math.max(...ends) : null;

  const lines =
    endMs === null
      ? []
      : series.map((s) => {
          const startMs = endMs - windowMs;
          const bucketMs = windowMs / BUCKETS;
          const samples: Array<{ timestamp: number; value: number }> = [];
          // One slice further back, so the line runs off the left edge instead of
          // starting short of it with a slice that's only partly in the window.
          for (const sample of dataStore.getHistoryAt(s.signal.msgID, windowMs + 2 * bucketMs, endMs)) {
            const raw = sample.data[s.signal.signalName]?.sensorReading;
            if (typeof raw !== "number") continue;
            const value = s.transform ? s.transform(raw) : raw;
            if (value !== null && Number.isFinite(value)) samples.push({ timestamp: sample.timestamp, value });
          }
          const bucketed = bucketSamples(samples, bucketMs);
          const yRange = sparkRange(
            bucketed.map((b) => b.value),
            s.range,
            s.minSpan,
          );
          const points = yRange ? toSparkPoints(bucketed, startMs, endMs, yRange) : [];
          return {
            color: s.color,
            points: points
              .map((p) => `${(p.x * 100).toFixed(2)},${(100 - PAD - p.y * (100 - 2 * PAD)).toFixed(2)}`)
              .join(" "),
          };
        });

  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" className={`block ${className}`} aria-hidden="true">
      <line x1="0" y1={100 - PAD} x2="100" y2={100 - PAD} stroke="currentColor" strokeOpacity={0.12} vectorEffect="non-scaling-stroke" />
      {lines.map(
        (line, i) =>
          line.points && (
            <polyline
              key={i}
              points={line.points}
              fill="none"
              stroke={line.color}
              strokeWidth={1.5}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ),
      )}
    </svg>
  );
}
