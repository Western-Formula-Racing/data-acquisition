import { useState } from "react";
import { Button } from "../Button";
import { getActiveDbcSignals } from "../../utils/canProcessor";
import {
  DEFAULT_SYSTEM_LINK_CONFIG,
  guessSpeedUnit,
  parseRatio,
  sameSignal,
  setSystemLinkConfig,
  toKmh,
  useSystemLinkConfig,
  type AccelUnit,
  type SignalRef,
  type SpeedDisplay,
  type SpeedUnit,
  type SystemLinkConfig,
  type SystemLinkLayout,
} from "../../lib/systemLinkConfig";
import SignalPicker from "./SignalPicker";

const SELECT_CLASS =
  "bg-zinc-800 text-white px-2 py-1 text-sm rounded border border-gray-600 focus:border-blue-500 outline-none h-9 w-full md:w-80 min-w-0";
const NUMBER_CLASS =
  "bg-zinc-800 text-white px-2 py-1 text-sm rounded border border-gray-600 focus:border-blue-500 outline-none h-9 w-24 shrink-0";

function positiveNumber(text: string): number | null {
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Uncontrolled, so typing "4." or "50:" isn't fought. Saves whenever the text parses. With
 * `optional`, clearing it saves null.
 */
function NumberField({
  label,
  value,
  onChange,
  parse = positiveNumber,
  optional = false,
  placeholder,
}: {
  label: string;
  value: number | null;
  onChange: (next: number | null) => void;
  parse?: (text: string) => number | null;
  optional?: boolean;
  placeholder?: string;
}) {
  return (
    <input
      type="text"
      inputMode="decimal"
      defaultValue={value === null ? "" : String(Number(value.toFixed(4)))}
      aria-label={label}
      placeholder={placeholder}
      className={NUMBER_CLASS}
      onChange={(e) => {
        const text = e.target.value.trim();
        if (text === "") {
          if (optional) onChange(null);
          return;
        }
        const next = parse(text);
        if (next !== null) onChange(next);
      }}
    />
  );
}

function Row({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-col md:flex-row w-full rounded-lg text-white bg-option gap-2 md:justify-between md:items-center px-4 py-3">
      <div className="flex flex-col min-w-0">
        <span className="text-sm font-medium">{label}</span>
        {hint && <span className="text-xs text-gray-400">{hint}</span>}
      </div>
      <div className="flex gap-3 items-start min-w-0">{children}</div>
    </div>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <span className="block text-xs font-semibold uppercase tracking-wider text-sidebarfg">{title}</span>
      {children}
    </section>
  );
}

/** Settings → System Link: how the page looks and which signals feed it, for this device. */
export default function SystemLinkSettingsTab() {
  const config = useSystemLinkConfig();
  const signals = getActiveDbcSignals();
  // The number fields are uncontrolled; remount them when everything is reset.
  const [resets, setResets] = useState(0);
  const update = (patch: Partial<SystemLinkConfig>) => setSystemLinkConfig({ ...config, ...patch });
  const dbcSignal = (ref: SignalRef) => signals.find((s) => sameSignal(s, ref));
  const fullScaleHint = (ref: SignalRef) => {
    const max = dbcSignal(ref)?.max;
    return max ? `${max} (DBC)` : "100";
  };
  const exampleKmh = toKmh(5000, config);

  return (
    <div className="flex flex-col gap-6" key={resets}>
      <div className="text-xs text-gray-400">These apply to the System Link page on this device only.</div>
      {signals.length === 0 && (
        <div className="text-sm text-amber-400">No DBC is loaded, so there are no signals to choose from.</div>
      )}

      <Group title="Display">
        <Row label="Layout" hint="The side panel holds link details, pack voltage and push-to-talk">
          <select
            className={SELECT_CLASS}
            value={config.layout}
            onChange={(e) => update({ layout: e.target.value as SystemLinkLayout })}
          >
            <option value="overlay">Overlays only</option>
            <option value="panel">Overlays and side panel</option>
          </select>
        </Row>
        <Row label="Speed shows as">
          <select
            className={SELECT_CLASS}
            value={config.speedDisplay}
            onChange={(e) => update({ speedDisplay: e.target.value as SpeedDisplay })}
          >
            <option value="gauge">Gauge and number</option>
            <option value="number">Number only</option>
          </select>
        </Row>
        {config.speedDisplay === "gauge" && (
          <Row label="Gauge top speed" hint="km/h">
            <NumberField label="Gauge top speed in km/h" value={config.speedMaxKmh} onChange={(v) => v && update({ speedMaxKmh: v })} />
          </Row>
        )}
      </Group>

      <Group title="Speed">
        <Row label="Signal" hint="There's no vehicle speed signal yet, so this defaults to motor RPM">
          <SignalPicker
            label="Speed"
            value={config.speed}
            signals={signals}
            onChange={(speed) => update({ speed, speedUnit: guessSpeedUnit(dbcSignal(speed)?.unit ?? "") ?? config.speedUnit })}
          />
        </Row>
        <Row label="Signal is in">
          <select
            className={SELECT_CLASS}
            value={config.speedUnit}
            onChange={(e) => update({ speedUnit: e.target.value as SpeedUnit })}
          >
            <option value="rpm">Motor RPM</option>
            <option value="kmh">km/h</option>
            <option value="mps">m/s</option>
            <option value="mph">mph</option>
          </select>
        </Row>
        {config.speedUnit === "rpm" && (
          <>
            <Row label="Gear reduction" hint="Motor turns per wheel turn. Teeth like 50:14, or a ratio">
              <NumberField label="Gear reduction" value={config.gearRatio} parse={parseRatio} onChange={(v) => v && update({ gearRatio: v })} />
            </Row>
            <Row
              label="Tire diameter"
              hint={exampleKmh === null ? "Inches" : `Inches. With these, 5000 rpm is about ${Math.round(exampleKmh)} km/h`}
            >
              <NumberField label="Tire diameter in inches" value={config.tireDiameterIn} onChange={(v) => v && update({ tireDiameterIn: v })} />
            </Row>
          </>
        )}
      </Group>

      <Group title="Pedals and pack">
        <Row label="Throttle" hint="The number is the reading that fills the bar. Empty uses the DBC maximum">
          <SignalPicker label="Throttle" value={config.throttle} signals={signals} onChange={(throttle) => update({ throttle })} />
          <NumberField
            label="Throttle reading that fills the bar"
            value={config.throttleFullScale}
            optional
            placeholder={fullScaleHint(config.throttle)}
            onChange={(throttleFullScale) => update({ throttleFullScale })}
          />
        </Row>
        <Row label="Brake">
          <SignalPicker label="Brake" value={config.brake} signals={signals} onChange={(brake) => update({ brake })} />
          <NumberField
            label="Brake reading that fills the bar"
            value={config.brakeFullScale}
            optional
            placeholder={fullScaleHint(config.brake)}
            onChange={(brakeFullScale) => update({ brakeFullScale })}
          />
        </Row>
        <Row label="Pack voltage" hint="The default is the inverter's DC bus, which reads near 0 until the tractive system is on">
          <SignalPicker label="Pack voltage" value={config.voltage} signals={signals} onChange={(voltage) => update({ voltage })} />
        </Row>
      </Group>

      <Group title="G-force">
        <Row label="Lateral" hint="Positive is to the right">
          <SignalPicker label="Lateral acceleration" value={config.lateral} signals={signals} onChange={(lateral) => update({ lateral })} />
        </Row>
        <Row label="Longitudinal" hint="Positive is accelerating">
          <SignalPicker
            label="Longitudinal acceleration"
            value={config.longitudinal}
            signals={signals}
            onChange={(longitudinal) => update({ longitudinal })}
          />
        </Row>
        <Row label="Units" hint="At rest, the vertical axis reads about 1 in g or 9.8 in m/s²">
          <select
            className={SELECT_CLASS}
            value={config.accelUnit}
            onChange={(e) => update({ accelUnit: e.target.value as AccelUnit })}
          >
            <option value="g">g</option>
            <option value="mps2">m/s²</option>
          </select>
        </Row>
        <Row label="Flip axes" hint="For how the IMU is mounted">
          <label className="items-center gap-2 text-sm cursor-pointer" style={{ display: "inline-flex" }}>
            <input type="checkbox" checked={config.invertLateral} onChange={(e) => update({ invertLateral: e.target.checked })} />
            Lateral
          </label>
          <label className="items-center gap-2 text-sm cursor-pointer" style={{ display: "inline-flex" }}>
            <input
              type="checkbox"
              checked={config.invertLongitudinal}
              onChange={(e) => update({ invertLongitudinal: e.target.checked })}
            />
            Longitudinal
          </label>
        </Row>
      </Group>

      <div className="flex">
        <Button
          variant="secondary"
          onClick={() => {
            setSystemLinkConfig(DEFAULT_SYSTEM_LINK_CONFIG);
            setResets((n) => n + 1);
          }}
        >
          Reset System Link to defaults
        </Button>
      </div>
    </div>
  );
}
