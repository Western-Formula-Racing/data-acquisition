import { useSyncExternalStore } from "react";

/**
 * Which signals the System Link page shows and how. Saved per device, since anyone on a
 * base station's hotspot can open it and none of them can change what the car sends.
 */
export interface SignalRef {
  /** As the DataStore keys it, e.g. "0x0A5". */
  msgID: string;
  signalName: string;
}

/** What the IMU's acceleration signals are in. The DBC doesn't say. */
export type AccelUnit = "mps2" | "g";

/** What the speed signal measures. Motor RPM needs the drivetrain to become road speed. */
export type SpeedUnit = "rpm" | "kmh" | "mps" | "mph";

export type SpeedDisplay = "gauge" | "number";

/** Overlays only, or overlays plus a side panel for link details, pack voltage and push-to-talk. */
export type SystemLinkLayout = "overlay" | "panel";

export interface SystemLinkConfig {
  layout: SystemLinkLayout;
  speed: SignalRef;
  speedUnit: SpeedUnit;
  /** Motor turns per wheel turn. Only used when the speed signal is motor RPM. */
  gearRatio: number;
  tireDiameterIn: number;
  speedDisplay: SpeedDisplay;
  /** The gauge's full scale. */
  speedMaxKmh: number;
  /** Shown as pack voltage. */
  voltage: SignalRef;
  throttle: SignalRef;
  brake: SignalRef;
  /** The reading that fills a pedal bar. Null means the signal's DBC maximum. */
  throttleFullScale: number | null;
  brakeFullScale: number | null;
  lateral: SignalRef;
  longitudinal: SignalRef;
  accelUnit: AccelUnit;
  invertLateral: boolean;
  invertLongitudinal: boolean;
}

export const STANDARD_GRAVITY = 9.80665;

export const SYSTEM_LINK_STORAGE_KEY = "pecan:system-link";

/**
 * From the team DBC and the car's CAD. There's no vehicle speed signal yet, so speed comes
 * from the motor's RPM through the 50:14 reduction and 16 in tires until a GNSS module
 * gives ground speed. Checked against a log from 2025-10-04:
 * - The front IMU reads about 1 on its vertical axis at rest, so it's in g.
 * - The VCU sends Throttle and Brake_Percent as 0 to 100, but the DBC scales them by 0.01,
 *   so they decode as 0 to 1 and their bars are full at 1. Brake rests near 0.15.
 *   VCU_Pedal_Info wasn't in that log.
 */
export const DEFAULT_SYSTEM_LINK_CONFIG: SystemLinkConfig = {
  layout: "overlay",
  speed: { msgID: "0x0A5", signalName: "INV_Motor_Speed" },
  speedUnit: "rpm",
  gearRatio: 50 / 14,
  tireDiameterIn: 16,
  speedDisplay: "gauge",
  speedMaxKmh: 120,
  voltage: { msgID: "0x0A7", signalName: "INV_DC_Bus_Voltage" },
  throttle: { msgID: "0x7D2", signalName: "Throttle" },
  brake: { msgID: "0x7D2", signalName: "Brake_Percent" },
  throttleFullScale: 1,
  brakeFullScale: 1,
  lateral: { msgID: "0x7E8", signalName: "Front_Accel_Y" },
  longitudinal: { msgID: "0x7E8", signalName: "Front_Accel_X" },
  accelUnit: "g",
  invertLateral: false,
  invertLongitudinal: false,
};

/**
 * Saves now hold only what a device changed, so a better default reaches devices that
 * never touched it. Saves without this version held every field, defaults included.
 */
const SAVE_VERSION = 2;

/** Defaults that unversioned saves recorded and that have since been corrected. */
const UNVERSIONED_DEFAULTS: Partial<Record<keyof SystemLinkConfig, unknown>> = {
  gearRatio: 4,
  accelUnit: "mps2",
  throttle: { msgID: "0x7D0", signalName: "pedalPosition" },
};

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function readSignalRef(value: unknown, fallback: SignalRef): SignalRef {
  if (typeof value !== "object" || value === null) return fallback;
  const { msgID, signalName } = value as Record<string, unknown>;
  return typeof msgID === "string" && msgID && typeof signalName === "string" && signalName
    ? { msgID, signalName }
    : fallback;
}

function readPositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function readChoice<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.includes(value as T) ? (value as T) : fallback;
}

/** A positive number, null for "not set", or the fallback when missing or malformed. */
function readOptionalPositive(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function parseSystemLinkConfig(raw: unknown): SystemLinkConfig {
  const defaults = DEFAULT_SYSTEM_LINK_CONFIG;
  if (typeof raw !== "object" || raw === null) return defaults;
  const fields = { ...(raw as Record<string, unknown>) };
  if (fields.version !== SAVE_VERSION) {
    for (const [key, oldDefault] of Object.entries(UNVERSIONED_DEFAULTS)) {
      if (sameValue(fields[key], oldDefault)) delete fields[key];
    }
  }
  return {
    layout: readChoice(fields.layout, ["overlay", "panel"], defaults.layout),
    speed: readSignalRef(fields.speed, defaults.speed),
    speedUnit: readChoice(fields.speedUnit, ["rpm", "kmh", "mps", "mph"], defaults.speedUnit),
    gearRatio: readPositive(fields.gearRatio, defaults.gearRatio),
    tireDiameterIn: readPositive(fields.tireDiameterIn, defaults.tireDiameterIn),
    speedDisplay: readChoice(fields.speedDisplay, ["gauge", "number"], defaults.speedDisplay),
    speedMaxKmh: readPositive(fields.speedMaxKmh, defaults.speedMaxKmh),
    voltage: readSignalRef(fields.voltage, defaults.voltage),
    throttle: readSignalRef(fields.throttle, defaults.throttle),
    brake: readSignalRef(fields.brake, defaults.brake),
    throttleFullScale: readOptionalPositive(fields.throttleFullScale, defaults.throttleFullScale),
    brakeFullScale: readOptionalPositive(fields.brakeFullScale, defaults.brakeFullScale),
    lateral: readSignalRef(fields.lateral, defaults.lateral),
    longitudinal: readSignalRef(fields.longitudinal, defaults.longitudinal),
    accelUnit: readChoice(fields.accelUnit, ["mps2", "g"], defaults.accelUnit),
    invertLateral: fields.invertLateral === true,
    invertLongitudinal: fields.invertLongitudinal === true,
  };
}

export function loadSystemLinkConfig(): SystemLinkConfig {
  try {
    const stored = localStorage.getItem(SYSTEM_LINK_STORAGE_KEY);
    return stored ? parseSystemLinkConfig(JSON.parse(stored)) : DEFAULT_SYSTEM_LINK_CONFIG;
  } catch {
    return DEFAULT_SYSTEM_LINK_CONFIG;
  }
}

export function saveSystemLinkConfig(config: SystemLinkConfig): void {
  const changed: Record<string, unknown> = { version: SAVE_VERSION };
  for (const key of Object.keys(config) as (keyof SystemLinkConfig)[]) {
    if (!sameValue(config[key], DEFAULT_SYSTEM_LINK_CONFIG[key])) changed[key] = config[key];
  }
  try {
    localStorage.setItem(SYSTEM_LINK_STORAGE_KEY, JSON.stringify(changed));
  } catch {
    // Private browsing can refuse storage. The choice still applies until the page reloads.
  }
}

// Settings and the page share one copy, so a change in Settings shows behind the modal.
let current: SystemLinkConfig | null = null;
const listeners = new Set<() => void>();

export function getSystemLinkConfig(): SystemLinkConfig {
  current ??= loadSystemLinkConfig();
  return current;
}

export function setSystemLinkConfig(next: SystemLinkConfig): void {
  current = next;
  saveSystemLinkConfig(next);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab on this device changed it.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== SYSTEM_LINK_STORAGE_KEY) return;
    current = null;
    listener();
  };
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}

export function useSystemLinkConfig(): SystemLinkConfig {
  return useSyncExternalStore(subscribe, getSystemLinkConfig);
}

/** An acceleration reading in g, the way the meter shows it. */
export function toG(value: number, unit: AccelUnit, invert: boolean): number {
  const g = unit === "mps2" ? value / STANDARD_GRAVITY : value;
  return invert ? -g : g;
}

const METERS_PER_INCH = 0.0254;

/**
 * A speed reading in km/h. Direction doesn't matter here, and motor RPM is often negative
 * going forward, so this is always positive. Null when the drivetrain numbers can't work.
 */
export function toKmh(
  value: number,
  config: Pick<SystemLinkConfig, "speedUnit" | "gearRatio" | "tireDiameterIn">,
): number | null {
  const speed = Math.abs(value);
  switch (config.speedUnit) {
    case "kmh":
      return speed;
    case "mps":
      return speed * 3.6;
    case "mph":
      return speed * 1.609344;
    case "rpm": {
      if (!(config.gearRatio > 0) || !(config.tireDiameterIn > 0)) return null;
      const wheelRpm = speed / config.gearRatio;
      const circumferenceM = Math.PI * config.tireDiameterIn * METERS_PER_INCH;
      return (wheelRpm * circumferenceM * 60) / 1000;
    }
  }
}

/** A guess at what a DBC unit like "angular_speed:rpm" or "km/h" means for speed. */
export function guessSpeedUnit(dbcUnit: string): SpeedUnit | null {
  const unit = dbcUnit.slice(dbcUnit.lastIndexOf(":") + 1).trim().toLowerCase();
  if (unit === "rpm") return "rpm";
  if (unit === "km/h" || unit === "kmh" || unit === "kph") return "kmh";
  if (unit === "m/s") return "mps";
  if (unit === "mph") return "mph";
  return null;
}

/**
 * How full a pedal bar is, from 0 to 1. A full scale from settings wins. Otherwise it's the
 * signal's DBC range, and since many DBCs leave that as [0|0], a missing range means 0 to
 * 100, as for a percentage.
 */
export function toFraction(value: number, min?: number, max?: number, fullScale?: number | null): number {
  let low = 0;
  let high = 100;
  if (fullScale && fullScale > 0) {
    high = fullScale;
  } else if (Number.isFinite(min) && Number.isFinite(max) && max! > min!) {
    low = min!;
    high = max!;
  }
  return Math.min(1, Math.max(0, (value - low) / (high - low)));
}

/** "50:14", "50/14" or "3.57" as a ratio, or null. */
export function parseRatio(text: string): number | null {
  const parts = text.split(/[:/]/).map((part) => part.trim());
  if (parts.length > 2 || parts.some((part) => part === "")) return null;
  const [a, b = "1"] = parts;
  const ratio = Number(a) / Number(b);
  return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
}

export function sameSignal(a: SignalRef, b: SignalRef): boolean {
  return a.msgID === b.msgID && a.signalName === b.signalName;
}
