import { useMemo } from "react";
import { useMessageHistory } from "../../lib/useDataStore";
import { sameSignal, toG, type SystemLinkConfig } from "../../lib/systemLinkConfig";
import { useSignalReading } from "./liveHooks";

/** The outer ring. FSAE cars rarely pass 2 g, and a point beyond it sits on the edge. */
const RANGE_G = 2;
const RINGS_G = [0.5, 1, 1.5, 2];
const TRAIL_MS = 1000;
const MAX_TRAIL_POINTS = 40;
const R = 100;

/** SVG position for a reading: lateral to the right, longitudinal (acceleration) up. */
function toPoint(latG: number, longG: number): { x: number; y: number } {
  const magnitude = Math.hypot(latG, longG);
  const scale = magnitude > RANGE_G ? RANGE_G / magnitude : 1;
  return { x: (latG * scale * R) / RANGE_G, y: (-longG * scale * R) / RANGE_G };
}

/**
 * A friction circle small enough to sit on the video. Its colors avoid the classes the
 * light theme remaps (bg-black/50, text-white), since it's always over video.
 */
export default function GForceOverlay({ config, inDbc }: Readonly<{ config: SystemLinkConfig; inDbc: boolean }>) {
  const { lateral, longitudinal, accelUnit, invertLateral, invertLongitudinal } = config;
  const lat = useSignalReading(lateral);
  const long = useSignalReading(longitudinal);
  // A trail only makes sense when both axes come in the same frame.
  const sharedMessage = lateral.msgID === longitudinal.msgID;
  const trailHistory = useMessageHistory(sharedMessage ? lateral.msgID : "", TRAIL_MS);

  const latG = lat.value === null ? null : toG(lat.value, accelUnit, invertLateral);
  const longG = long.value === null ? null : toG(long.value, accelUnit, invertLongitudinal);
  const combinedG = latG !== null && longG !== null ? Math.hypot(latG, longG) : null;
  const fresh = lat.fresh && long.fresh;

  const trail = useMemo(() => {
    if (!sharedMessage || !fresh) return "";
    const points: string[] = [];
    const step = Math.max(1, Math.ceil(trailHistory.length / MAX_TRAIL_POINTS));
    for (let i = 0; i < trailHistory.length; i += step) {
      const x = trailHistory[i].data?.[lateral.signalName]?.sensorReading;
      const y = trailHistory[i].data?.[longitudinal.signalName]?.sensorReading;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const p = toPoint(toG(x, accelUnit, invertLateral), toG(y, accelUnit, invertLongitudinal));
      points.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`);
    }
    return points.join(" ");
  }, [sharedMessage, fresh, trailHistory, lateral.signalName, longitudinal.signalName, accelUnit, invertLateral, invertLongitudinal]);

  const dot = latG !== null && longG !== null ? toPoint(latG, longG) : null;
  const problem = !inDbc
    ? "The IMU signals aren't in the loaded DBC"
    : sameSignal(lateral, longitudinal)
      ? "Both axes use the same signal"
      : null;

  return (
    <div
      className="flex flex-col items-center gap-1 rounded-2xl bg-black/55 backdrop-blur-sm p-1.5 [text-shadow:0_1px_2px_rgba(0,0,0,0.7)]"
      title={problem ?? `${lateral.signalName} / ${longitudinal.signalName}`}
    >
      <svg
        viewBox="-106 -106 212 212"
        className="w-20 h-20 sm:w-28 sm:h-28 lg:w-36 lg:h-36 xl:w-40 xl:h-40 drop-shadow-[0_1px_1px_rgba(0,0,0,0.6)]"
        role="img"
        aria-label={combinedG === null ? "G-force, no reading" : `G-force ${combinedG.toFixed(2)} g`}
      >
        <g stroke="white" fill="none">
          {RINGS_G.map((g) => (
            <circle key={g} r={(g / RANGE_G) * R} strokeOpacity={g === 1 ? 0.4 : 0.18} strokeWidth={g === 1 ? 2 : 1.5} />
          ))}
          <line x1={-R} y1={0} x2={R} y2={0} strokeOpacity={0.15} strokeWidth={1.5} />
          <line x1={0} y1={-R} x2={0} y2={R} strokeOpacity={0.15} strokeWidth={1.5} />
        </g>
        {trail && (
          <polyline
            points={trail}
            stroke="#34d399"
            strokeOpacity={0.5}
            strokeWidth={4}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        )}
        {dot && (
          <circle cx={dot.x} cy={dot.y} r={10} fill={fresh ? "#34d399" : "#f59e0b"} fillOpacity={fresh ? 1 : 0.6} stroke="black" strokeOpacity={0.5} strokeWidth={2} />
        )}
      </svg>
      <span className={`font-footer text-xs sm:text-sm lg:text-base leading-none ${fresh ? "text-white/90" : "text-white/45"}`}>
        {combinedG === null ? "—" : combinedG.toFixed(2)}
        <span className="ml-0.5 text-[10px] lg:text-xs text-white/60">g</span>
      </span>
    </div>
  );
}
