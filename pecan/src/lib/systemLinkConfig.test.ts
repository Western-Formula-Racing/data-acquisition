import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SYSTEM_LINK_CONFIG,
  getSystemLinkConfig,
  guessSpeedUnit,
  loadSystemLinkConfig,
  parseRatio,
  parseSystemLinkConfig,
  saveSystemLinkConfig,
  setSystemLinkConfig,
  STANDARD_GRAVITY,
  toFraction,
  toG,
  toKmh,
} from "./systemLinkConfig";

describe("systemLinkConfig", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("uses the team DBC's signals until someone chooses others", () => {
    expect(loadSystemLinkConfig()).toEqual(DEFAULT_SYSTEM_LINK_CONFIG);
  });

  it("keeps a device's choices across reloads", () => {
    const chosen = {
      ...DEFAULT_SYSTEM_LINK_CONFIG,
      speed: { msgID: "0x0B0", signalName: "INV_Fast_Motor_Speed" },
      accelUnit: "g" as const,
      invertLateral: true,
      layout: "panel" as const,
      speedDisplay: "number" as const,
      gearRatio: 3.5,
    };
    saveSystemLinkConfig(chosen);

    expect(loadSystemLinkConfig()).toEqual(chosen);
  });

  it("falls back to defaults for anything missing or malformed", () => {
    const parsed = parseSystemLinkConfig({
      speed: { msgID: "", signalName: "X" },
      voltage: "not an object",
      accelUnit: "furlongs",
      invertLongitudinal: "yes",
      layout: "sideways",
      speedUnit: "knots",
      gearRatio: 0,
      tireDiameterIn: -16,
      speedMaxKmh: "fast",
    });

    expect(parsed).toEqual(DEFAULT_SYSTEM_LINK_CONFIG);
  });

  it("survives storage holding something that isn't JSON", () => {
    localStorage.setItem("pecan:system-link", "{oops");

    expect(loadSystemLinkConfig()).toEqual(DEFAULT_SYSTEM_LINK_CONFIG);
  });

  it("converts acceleration to g", () => {
    expect(toG(STANDARD_GRAVITY, "mps2", false)).toBeCloseTo(1);
    expect(toG(1.5, "g", false)).toBe(1.5);
    expect(toG(1.5, "g", true)).toBe(-1.5);
  });

  it("turns motor RPM into road speed through the gear ratio and tire size", () => {
    const drivetrain = { speedUnit: "rpm" as const, gearRatio: 4, tireDiameterIn: 16 };
    // 5500 rpm / 4 = 1375 wheel rpm, times a 16 in (0.4064 m) tire's circumference.
    expect(toKmh(5500, drivetrain)).toBeCloseTo(105.33, 1);
    expect(toKmh(-5500, drivetrain)).toBeCloseTo(105.33, 1);
    expect(toKmh(5500, { ...drivetrain, gearRatio: 0 })).toBeNull();
  });

  it("converts other speed units to km/h", () => {
    const rest = { gearRatio: 4, tireDiameterIn: 16 };
    expect(toKmh(80, { speedUnit: "kmh", ...rest })).toBe(80);
    expect(toKmh(10, { speedUnit: "mps", ...rest })).toBeCloseTo(36);
    expect(toKmh(50, { speedUnit: "mph", ...rest })).toBeCloseTo(80.47, 2);
  });

  it("guesses what a DBC speed unit means", () => {
    expect(guessSpeedUnit("angular_speed:rpm")).toBe("rpm");
    expect(guessSpeedUnit("km/h")).toBe("kmh");
    expect(guessSpeedUnit("speed:m/s")).toBe("mps");
    expect(guessSpeedUnit("V")).toBeNull();
  });

  it("places a pedal reading within its DBC range", () => {
    expect(toFraction(50, 0, 100)).toBe(0.5);
    expect(toFraction(2.5, 0, 5)).toBe(0.5);
    expect(toFraction(150, 0, 100)).toBe(1);
    expect(toFraction(-3, 0, 100)).toBe(0);
    // [0|0] means the DBC doesn't say, so assume a percentage.
    expect(toFraction(25, 0, 0)).toBe(0.25);
    expect(toFraction(25)).toBe(0.25);
    // A full scale from settings wins over the DBC, e.g. Throttle decoding as 0 to 1.
    expect(toFraction(0.5, 0, 100, 1)).toBe(0.5);
  });

  it("reads a gear reduction written as teeth or as a ratio", () => {
    expect(parseRatio("50:14")).toBeCloseTo(3.5714, 4);
    expect(parseRatio("50 / 14")).toBeCloseTo(3.5714, 4);
    expect(parseRatio("3.5")).toBe(3.5);
    expect(parseRatio("0")).toBeNull();
    expect(parseRatio("fast")).toBeNull();
    expect(parseRatio("50:")).toBeNull();
    expect(parseRatio("1:2:3")).toBeNull();
  });

  it("uses the car's 50:14 reduction and 16 in tires", () => {
    // The fastest motor speed in the 2025-10-04 log.
    expect(toKmh(4314, DEFAULT_SYSTEM_LINK_CONFIG)).toBeCloseTo(92.5, 1);
  });

  it("saves only what a device changed", () => {
    saveSystemLinkConfig({ ...DEFAULT_SYSTEM_LINK_CONFIG, layout: "panel" });

    expect(JSON.parse(localStorage.getItem("pecan:system-link")!)).toEqual({ version: 2, layout: "panel" });
  });

  it("drops the old defaults that saves recorded before they were versioned", () => {
    const parsed = parseSystemLinkConfig({
      layout: "panel",
      gearRatio: 4,
      tireDiameterIn: 18,
      accelUnit: "mps2",
      throttle: { msgID: "0x7D0", signalName: "pedalPosition" },
    });

    expect(parsed).toEqual({ ...DEFAULT_SYSTEM_LINK_CONFIG, layout: "panel", tireDiameterIn: 18 });
  });

  it("keeps an old default that a device chose after versioning", () => {
    expect(parseSystemLinkConfig({ version: 2, gearRatio: 4, accelUnit: "mps2" })).toMatchObject({
      gearRatio: 4,
      accelUnit: "mps2",
    });
  });

  it("lets a pedal bar go back to the DBC range", () => {
    expect(parseSystemLinkConfig({ version: 2, throttleFullScale: null }).throttleFullScale).toBeNull();
    expect(parseSystemLinkConfig({ version: 2, throttleFullScale: "x" }).throttleFullScale).toBe(1);
  });

  it("shares a change with everything reading the config and keeps it", () => {
    const next = { ...DEFAULT_SYSTEM_LINK_CONFIG, layout: "panel" as const };
    setSystemLinkConfig(next);

    expect(getSystemLinkConfig()).toBe(next);
    expect(loadSystemLinkConfig()).toEqual(next);
  });
});
