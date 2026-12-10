import { MicOff, X } from "lucide-react";
import { toKmh, type SystemLinkConfig } from "../../lib/systemLinkConfig";
import type { DbcSignalRef } from "../../utils/canProcessor";
import { formatRtt, TONE_DOT, type LinkState } from "./useLinkState";
import {
  CAR_PI_HOT_C,
  CAR_PI_TEMP_SIGNAL,
  CAR_PI_WARM_C,
  formatReading,
  HV_ON_V,
  useAccumulatorTemps,
  usePedal,
  useSignalReading,
  useVcuStateName,
  type SignalReading,
} from "./liveHooks";
import Sparkline, { type SparkSeries } from "./Sparkline";
import { ALERT_THRESHOLDS } from "../accumulator/AccumulatorTypes";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <span className="text-[11px] font-semibold uppercase tracking-wider text-sidebarfg">{title}</span>
      {children}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 text-sm">
      <span className="text-sidebarfg">{label}</span>
      <span className="font-footer text-white">{value}</span>
    </div>
  );
}

/** A reading with the last 20 s beside it. */
function SparkRow({
  label,
  value,
  unit,
  fresh,
  series,
  title,
}: {
  label: string;
  value: string;
  unit?: string;
  fresh: boolean;
  series: SparkSeries;
  title?: string;
}) {
  return (
    <div className="grid grid-cols-[4rem_4.25rem_1fr] items-center gap-2 text-sm" title={title}>
      <span className="text-sidebarfg truncate">{label}</span>
      <span className={`font-footer text-white text-right tabular-nums whitespace-nowrap ${fresh ? "" : "opacity-40"}`}>
        {value}
        {unit && <span className="ml-0.5 text-[10px] text-sidebarfg">{unit}</span>}
      </span>
      <Sparkline series={[series]} className="h-5 w-full text-sidebarfg" />
    </div>
  );
}

/**
 * The pack voltage, or "HV off" while the bus is below high voltage, with the VCU's state
 * underneath when the DBC names it.
 */
function PackVoltage({ voltage, vcuState }: { voltage: SignalReading; vcuState: string | null }) {
  const hvOff = voltage.value !== null && voltage.value < HV_ON_V;
  return (
    <div className={voltage.fresh ? "" : "opacity-40"}>
      {hvOff ? (
        <span className="font-footer text-2xl leading-none text-sidebarfg" title={`${formatReading(voltage.value!)} V, below ${HV_ON_V} V`}>
          HV off
        </span>
      ) : (
        <span className="font-footer text-3xl leading-none text-white">
          {voltage.value === null ? "—" : formatReading(voltage.value)}
          <span className="ml-1 text-sm text-sidebarfg">V</span>
        </span>
      )}
      {vcuState && <div className="mt-1 text-xs text-sidebarfg">VCU {vcuState}</div>}
    </div>
  );
}

function accumulatorTempClass(celsius: number | null): string {
  if (celsius === null) return "text-white";
  if (celsius >= ALERT_THRESHOLDS.overTemp.critical) return "text-red-400";
  if (celsius >= ALERT_THRESHOLDS.overTemp.warning) return "text-amber-300";
  return "text-white";
}

/** Min, average and max across the accumulator's thermistors, with max's trend when the BMS sends it. */
function AccumulatorTemps() {
  const temps = useAccumulatorTemps();
  const show = (v: number | null) => (v === null ? "—" : v.toFixed(1));
  const cell = (label: string, value: number | null, className = "text-white") => (
    <div className="flex flex-col items-center">
      <span className="text-[10px] uppercase tracking-wider text-sidebarfg">{label}</span>
      <span className={`font-footer text-lg leading-tight tabular-nums ${className}`}>
        {show(value)}
        <span className="ml-0.5 text-[10px] text-sidebarfg">°C</span>
      </span>
    </div>
  );
  return (
    <div
      className={temps.fresh ? "" : "opacity-40"}
      title={
        temps.count > 0
          ? `Across ${temps.count} thermistors. Warning at ${ALERT_THRESHOLDS.overTemp.warning} °C, critical at ${ALERT_THRESHOLDS.overTemp.critical} °C.`
          : "No thermistor readings yet."
      }
    >
      <div className="grid grid-cols-3">
        {cell("Min", temps.min)}
        {cell("Avg", temps.avg)}
        {cell("Max", temps.max, accumulatorTempClass(temps.max))}
      </div>
      {temps.maxSignal && (
        <Sparkline series={[{ signal: temps.maxSignal, color: "#f87171", minSpan: 10 }]} className="h-5 w-full mt-1 text-sidebarfg" />
      )}
    </div>
  );
}

function piTempClass(celsius: number | null): string {
  if (celsius === null) return "text-white";
  if (celsius >= CAR_PI_HOT_C) return "text-red-400";
  if (celsius >= CAR_PI_WARM_C) return "text-amber-300";
  return "text-white";
}

/**
 * Push-to-talk has nowhere to send voice yet, and browsers only allow the microphone on
 * HTTPS. It says so quietly rather than looking like it works.
 */
function PushToTalk() {
  const micAllowed = globalThis.isSecureContext === true && !!navigator.mediaDevices?.getUserMedia;
  const detail = micAllowed
    ? "There's no voice link to the car yet."
    : "There's no voice link to the car yet, and the microphone also needs this page on HTTPS.";
  return (
    <div className="flex items-center gap-3" title={detail}>
      <div
        role="img"
        aria-label="Push to talk, not set up yet"
        className="w-11 h-11 shrink-0 rounded-full flex items-center justify-center bg-data-textbox-bg border-[1px] border-sidebarfg/20 opacity-60"
      >
        <MicOff className="w-5 h-5 text-sidebarfg" />
      </div>
      <span className="text-xs text-sidebarfg">Not set up yet</span>
    </div>
  );
}

/**
 * The less glanceable things, off the video. Below it on a phone held upright, where the
 * 16:9 picture leaves room, and beside it otherwise.
 */
export default function SystemLinkPanel({
  link,
  config,
  signals,
  onClose,
}: Readonly<{ link: LinkState; config: SystemLinkConfig; signals: DbcSignalRef[]; onClose: () => void }>) {
  const voltage = useSignalReading(config.voltage);
  const vcuState = useVcuStateName(signals);
  const speed = useSignalReading(config.speed);
  const throttle = usePedal(config.throttle, config.throttleFullScale, signals);
  const brake = usePedal(config.brake, config.brakeFullScale, signals);
  const piTemp = useSignalReading(CAR_PI_TEMP_SIGNAL);
  const kmh = speed.value === null ? null : toKmh(speed.value, config);
  const percent = (fraction: number | null) => (fraction === null ? "—" : String(Math.round(fraction * 100)));

  return (
    <aside className="relative shrink-0 max-h-[45%] md:max-h-none md:w-72 overflow-y-auto bg-sidebar p-4 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-1 content-start gap-x-6 gap-y-5 md:gap-y-6 border-t-[1px] md:border-t-0 md:border-l-[1px] border-sidebarfg/15">
      {/* Top right, in the spot the button that opened the panel was. */}
      <button
        type="button"
        onClick={onClose}
        aria-label="Hide side panel"
        title="Hide side panel"
        className="absolute top-2 right-4 p-1.5 text-sidebarfg hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
        style={{ borderRadius: 6 }}
      >
        <X className="w-4 h-4" />
      </button>

      <Section title="Link">
        <div className="flex items-center gap-2">
          <span className={`w-2.5 h-2.5 rounded-full ${TONE_DOT[link.tone]}`} />
          <span className="font-footer text-base text-white">{link.label}</span>
        </div>
        <Stat label="Packets/sec" value={link.received === null ? "—" : String(link.received)} />
        <Stat label="Lost/sec" value={link.missing === null ? "—" : String(link.missing)} />
        <Stat label="Round trip" value={formatRtt(link.rttMs)} />
      </Section>

      <Section title="Pack voltage">
        <PackVoltage voltage={voltage} vcuState={vcuState} />
        <Sparkline series={[{ signal: config.voltage, color: "#fbbf24", minSpan: 20 }]} className="h-6 w-full text-sidebarfg" />
      </Section>

      <Section title="Accumulator temperature">
        <AccumulatorTemps />
      </Section>

      <Section title="Driving">
        <SparkRow
          label="Speed"
          value={kmh === null ? "—" : String(Math.round(kmh))}
          unit="km/h"
          fresh={speed.fresh}
          series={{ signal: config.speed, color: "#e2e8f0", range: [0, config.speedMaxKmh], transform: (v) => toKmh(v, config) }}
        />
        {config.speedUnit === "rpm" && (
          <SparkRow
            label="Motor"
            value={speed.value === null ? "—" : String(Math.round(Math.abs(speed.value)))}
            unit="rpm"
            fresh={speed.fresh}
            series={{ signal: config.speed, color: "#a5b4fc", minSpan: 500, transform: (v) => Math.abs(v) }}
            title={config.speed.signalName}
          />
        )}
        <SparkRow
          label="Throttle"
          value={percent(throttle.fraction)}
          unit="%"
          fresh={throttle.fresh}
          series={{ signal: config.throttle, color: "#34d399", range: [0, 1], transform: throttle.toPedalFraction }}
          title={throttle.title}
        />
        <SparkRow
          label="Brake"
          value={percent(brake.fraction)}
          unit="%"
          fresh={brake.fresh}
          series={{ signal: config.brake, color: "#f43f5e", range: [0, 1], transform: brake.toPedalFraction }}
          title={brake.title}
        />
      </Section>

      <Section title="Car Pi">
        <SparkRow
          label="CPU"
          value={piTemp.value === null ? "—" : piTemp.value.toFixed(1)}
          unit="°C"
          fresh={piTemp.fresh}
          series={{ signal: CAR_PI_TEMP_SIGNAL, color: "#fb923c", minSpan: 10 }}
          title={
            piTemp.value === null
              ? "No reading. The car sends this from the telemetry service, so it needs the car updated and linked."
              : `The car Pi's CPU. It slows itself down at ${CAR_PI_HOT_C} °C.`
          }
        />
        {piTemp.value !== null && piTemp.value >= CAR_PI_WARM_C && (
          <span className={`text-xs ${piTempClass(piTemp.value)}`}>
            {piTemp.value >= CAR_PI_HOT_C ? "Hot: the Pi is slowing itself down." : "Warm: it slows down at 80 °C."}
          </span>
        )}
      </Section>

      <Section title="Push to talk">
        <PushToTalk />
      </Section>
    </aside>
  );
}
