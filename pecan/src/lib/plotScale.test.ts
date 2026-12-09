import { describe, expect, it } from "vitest";
import { assignAxes, formatPlotValue, representableRange, signalPlotRange, type AxisLookup } from "./plotScale";
import type { SignalAxisDef } from "../utils/canProcessor";

// Lines from the team DBC.
const MOTOR_SPEED: SignalAxisDef = { min: -32768, max: 32767, unit: "angular_speed:rpm", length: 16, signed: true, factor: 1, offset: 0 };
const THROTTLE: SignalAxisDef = { min: 0, max: 100, unit: "", length: 8, signed: false, factor: 0.01, offset: 0 };
const BRAKE: SignalAxisDef = { min: 0, max: 100, unit: "", length: 16, signed: false, factor: 0.01, offset: 0 };
const STATE: SignalAxisDef = { min: 0, max: 6, unit: "", length: 8, signed: false, factor: 1, offset: 0 };
const FLAG: SignalAxisDef = { min: 0, max: 0, unit: "", length: 1, signed: false, factor: 1, offset: 0 };
const CELL_V: SignalAxisDef = { min: 0, max: 5, unit: "voltage:V", length: 16, signed: false, factor: 0.001, offset: 0 };
const STATE_NAMES = { 0: "START", 1: "PRECHARGE_ENABLE", 4: "DRIVE", 6: "DEVICE_FAULT" };

describe("representableRange", () => {
  it("covers what the bits can hold", () => {
    expect(representableRange(MOTOR_SPEED)).toEqual([-32768, 32767]);
    expect(representableRange(THROTTLE)?.[1]).toBeCloseTo(2.55);
    expect(representableRange({ length: 8, signed: false, factor: -1, offset: 0 })).toEqual([-255, 0]);
  });

  it("is null without the signal's layout", () => {
    expect(representableRange({ min: 0, max: 1 })).toBeNull();
    expect(representableRange(null)).toBeNull();
  });
});

describe("signalPlotRange", () => {
  it("ignores a range that is just the type's limits", () => {
    expect(signalPlotRange(MOTOR_SPEED)).toBeNull();
  });

  it("ignores a range the bits can't reach", () => {
    expect(signalPlotRange(THROTTLE)).toBeNull();
  });

  it("keeps a range narrower than the bits", () => {
    expect(signalPlotRange(CELL_V)).toEqual([0, 5]);
    expect(signalPlotRange(BRAKE)).toEqual([0, 100]);
  });

  it("uses the bits for flags with no range", () => {
    expect(signalPlotRange(FLAG)).toEqual([0, 1]);
  });

  it("pads named values so the top and bottom states show", () => {
    expect(signalPlotRange(STATE, STATE_NAMES)).toEqual([-0.5, 6.5]);
  });

  it("keeps a range when the layout is unknown", () => {
    expect(signalPlotRange({ min: 0, max: 600 })).toEqual([0, 600]);
    expect(signalPlotRange({ min: 5, max: 5 })).toBeNull();
  });
});

describe("assignAxes", () => {
  const defs: Record<string, AxisLookup> = {
    Motor_Speed: { def: MOTOR_SPEED, valueNames: null },
    Fast_Motor_Speed: { def: MOTOR_SPEED, valueNames: null },
    Throttle: { def: THROTTLE, valueNames: null },
    Cell1: { def: CELL_V, valueNames: null },
    Cell2: { def: CELL_V, valueNames: null },
    State: { def: STATE, valueNames: STATE_NAMES },
  };
  const lookup = (name: string) => defs[name] ?? { def: null, valueNames: null };

  it("gives motor speed and throttle an axis each", () => {
    const { axisOf, axes } = assignAxes(
      [{ signalName: "Motor_Speed", unit: "angular_speed:rpm" }, { signalName: "Throttle", unit: "" }],
      "dbc",
      lookup
    );
    expect(axisOf).toEqual([0, 1]);
    expect(axes.map((a) => a.range)).toEqual([null, null]);
  });

  it("shares an axis between signals with the same unit and range", () => {
    const { axisOf, axes } = assignAxes(
      [{ signalName: "Cell1", unit: "voltage:V" }, { signalName: "Cell2", unit: "voltage:V" }, { signalName: "Motor_Speed", unit: "angular_speed:rpm" }, { signalName: "Fast_Motor_Speed", unit: "angular_speed:rpm" }],
      "dbc",
      lookup
    );
    expect(axisOf).toEqual([0, 0, 1, 1]);
    expect(axes[0].range).toEqual([0, 5]);
  });

  it("fits every axis to the data in auto, except named states", () => {
    const { axes } = assignAxes(
      [{ signalName: "Cell1", unit: "voltage:V" }, { signalName: "State", unit: "" }],
      "auto",
      lookup
    );
    expect(axes[0].range).toBeNull();
    expect(axes[1].range).toEqual([-0.5, 6.5]);
    expect(axes[1].valueNames).toBe(STATE_NAMES);
  });

  it("never shares a named state's axis", () => {
    const { axisOf } = assignAxes(
      [{ signalName: "State", unit: "" }, { signalName: "Throttle", unit: "" }],
      "dbc",
      lookup
    );
    expect(axisOf).toEqual([0, 1]);
  });
});

describe("formatPlotValue", () => {
  it("keeps about four significant digits", () => {
    expect(formatPlotValue(4123.7)).toBe("4124");
    expect(formatPlotValue(312.25)).toBe("312.3");
    expect(formatPlotValue(3.14159)).toBe("3.14");
    expect(formatPlotValue(0.4567)).toBe("0.457");
    expect(formatPlotValue(0)).toBe("0");
  });
});
