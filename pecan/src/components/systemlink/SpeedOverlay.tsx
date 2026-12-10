import type { DbcSignalRef } from "../../utils/canProcessor";
import { sameSignal, toKmh, type SystemLinkConfig } from "../../lib/systemLinkConfig";
import { usePedal, useSignalReading } from "./liveHooks";
import Sparkline from "./Sparkline";

const BRAKE_COLOR = "#f43f5e";
const THROTTLE_COLOR = "#34d399";

// The gauge sweeps 240°, from bottom left over the top to bottom right. SVG angles run
// clockwise from 3 o'clock.
const START_DEG = 150;
const SWEEP_DEG = 240;
const ARC_R = 50;

function polar(deg: number, r: number): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180;
  return { x: r * Math.cos(rad), y: r * Math.sin(rad) };
}

function arcPath(fromDeg: number, toDeg: number, r: number): string {
  const a = polar(fromDeg, r);
  const b = polar(toDeg, r);
  const largeArc = toDeg - fromDeg > 180 ? 1 : 0;
  return `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${b.x.toFixed(2)} ${b.y.toFixed(2)}`;
}

function tickStep(maxKmh: number): number {
  if (maxKmh <= 160) return 20;
  if (maxKmh <= 400) return 50;
  return 100;
}

function SpeedGauge({ kmh, maxKmh, fresh }: { kmh: number | null; maxKmh: number; fresh: boolean }) {
  const fraction = kmh === null ? 0 : Math.min(1, kmh / maxKmh);
  const step = tickStep(maxKmh);
  const ticks: number[] = [];
  for (let v = 0; v <= maxKmh; v += step) ticks.push(v);

  return (
    <svg viewBox="-56 -56 112 88" className="w-24 sm:w-32 lg:w-40 xl:w-48 drop-shadow-[0_1px_1px_rgba(0,0,0,0.6)]" role="img" aria-label={kmh === null ? "Speed, no reading" : `Speed ${Math.round(kmh)} km/h`}>
      <path d={arcPath(START_DEG, START_DEG + SWEEP_DEG, ARC_R)} stroke="white" strokeOpacity={0.18} strokeWidth={7} strokeLinecap="round" fill="none" />
      {fraction > 0.004 && (
        <path
          d={arcPath(START_DEG, START_DEG + SWEEP_DEG * fraction, ARC_R)}
          stroke="white"
          strokeOpacity={fresh ? 0.9 : 0.35}
          strokeWidth={7}
          strokeLinecap="round"
          fill="none"
        />
      )}
      <g stroke="white" strokeOpacity={0.35} strokeWidth={1.5}>
        {ticks.map((v) => {
          const deg = START_DEG + (SWEEP_DEG * v) / maxKmh;
          const a = polar(deg, 40);
          const b = polar(deg, 44);
          return <line key={v} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />;
        })}
      </g>
      <text
        y={10}
        textAnchor="middle"
        className="font-footer"
        fontSize={28}
        fill="white"
        fillOpacity={fresh ? 0.95 : 0.4}
      >
        {kmh === null ? "—" : Math.round(kmh)}
      </text>
      <text y={27} textAnchor="middle" className="font-footer" fontSize={9} fill="white" fillOpacity={0.6}>
        km/h
      </text>
    </svg>
  );
}

function SpeedNumber({ kmh, fresh }: { kmh: number | null; fresh: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center min-w-[3.5rem] px-1">
      <span className={`font-footer text-3xl sm:text-4xl lg:text-5xl leading-none ${fresh ? "text-white/95" : "text-white/40"}`}>
        {kmh === null ? "—" : Math.round(kmh)}
      </span>
      <span className="font-footer text-[10px] lg:text-xs text-white/60 mt-1">km/h</span>
    </div>
  );
}

function PedalBar({
  label,
  fraction,
  fresh,
  color,
  title,
}: {
  label: string;
  fraction: number | null;
  fresh: boolean;
  color: string;
  title: string;
}) {
  return (
    <div className="flex flex-col items-center gap-1" title={title}>
      <div className="relative flex-1 w-1.5 sm:w-2 lg:w-2.5 rounded-full bg-white/15 overflow-hidden">
        <div
          className="absolute inset-x-0 bottom-0 rounded-full"
          style={{ height: `${(fraction ?? 0) * 100}%`, backgroundColor: color, opacity: fresh ? 1 : 0.4 }}
        />
      </div>
      <span className="font-footer text-[9px] lg:text-[11px] leading-none text-white/55">{label}</span>
    </div>
  );
}

/** Speed, with brake and throttle bars either side. Small enough to sit on the video. */
export default function SpeedOverlay({
  config,
  signals,
  showTrace = false,
}: Readonly<{ config: SystemLinkConfig; signals: DbcSignalRef[]; showTrace?: boolean }>) {
  const speed = useSignalReading(config.speed);
  const brake = usePedal(config.brake, config.brakeFullScale, signals);
  const throttle = usePedal(config.throttle, config.throttleFullScale, signals);
  const kmh = speed.value === null ? null : toKmh(speed.value, config);
  const speedInDbc = signals.some((s) => sameSignal(s, config.speed));

  return (
    <div className="flex flex-col gap-1 rounded-2xl bg-black/55 backdrop-blur-sm px-2 py-1.5 [text-shadow:0_1px_2px_rgba(0,0,0,0.7)]">
      <div className="flex items-stretch gap-2">
        <PedalBar label="B" color={BRAKE_COLOR} fraction={brake.fraction} fresh={brake.fresh} title={brake.title} />
        <div title={speedInDbc ? config.speed.signalName : `${config.speed.signalName} isn't in the loaded DBC`}>
          {config.speedDisplay === "gauge" ? (
            <SpeedGauge kmh={kmh} maxKmh={config.speedMaxKmh} fresh={speed.fresh} />
          ) : (
            <SpeedNumber kmh={kmh} fresh={speed.fresh} />
          )}
        </div>
        <PedalBar label="T" color={THROTTLE_COLOR} fraction={throttle.fraction} fresh={throttle.fresh} title={throttle.title} />
      </div>
      {showTrace && (
        <div title="Last 10 s: speed in white, throttle in green, brake in red">
          <Sparkline
            windowMs={10_000}
            className="h-6 lg:h-8 w-full text-white"
            series={[
              { signal: config.brake, color: BRAKE_COLOR, range: [0, 1], transform: brake.toPedalFraction },
              { signal: config.throttle, color: THROTTLE_COLOR, range: [0, 1], transform: throttle.toPedalFraction },
              { signal: config.speed, color: "#ffffff", range: [0, config.speedMaxKmh], transform: (v) => toKmh(v, config) },
            ]}
          />
        </div>
      )}
    </div>
  );
}
