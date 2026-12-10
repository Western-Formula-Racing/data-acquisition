import { describe, expect, it } from "vitest";
import { assignAxes, formatPlotValue, placeAxes, representableRange, signalPlotRange, signalValueFormat, type AxisLookup } from "./plotScale";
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

describe("signalValueFormat", () => {
  it("takes its decimals from the DBC factor", () => {
    expect(signalValueFormat(THROTTLE).decimals).toBe(2);
    expect(signalValueFormat(CELL_V).decimals).toBe(3);
    expect(signalValueFormat(MOTOR_SPEED).decimals).toBe(0);
    expect(signalValueFormat({ factor: 0.05, offset: 0, length: 8 }).decimals).toBe(2);
    expect(signalValueFormat({ factor: 0.0001, offset: 0, length: 16 }).decimals).toBe(3);
  });

  it("reserves room for the widest value, sign included", () => {
    expect(signalValueFormat(MOTOR_SPEED).widthCh).toBe(6);
    expect(signalValueFormat(BRAKE).widthCh).toBe(6);
  });

  it("guesses for signals the DBC doesn't describe", () => {
    expect(signalValueFormat(null)).toEqual({ decimals: 2, widthCh: 7 });
  });
});

describe("formatPlotValue", () => {
  it("keeps the same decimals through 0", () => {
    expect(formatPlotValue(0.0123, 2)).toBe("0.01");
    expect(formatPlotValue(0, 2)).toBe("0.00");
    expect(formatPlotValue(-0.0123, 2)).toBe("-0.01");
    expect(formatPlotValue(-0.001, 2)).toBe("0.00");
    expect(formatPlotValue(4123.7, 0)).toBe("4124");
  });
});

describe("placeAxes", () => {
  it("puts one axis on the left with a bare right edge", () => {
    expect(placeAxes([46], 600)).toEqual({
      marginLeftPx: 46,
      marginRightPx: 10,
      domain: [0, 1],
      placements: [{ side: "left", position: null, visible: true }],
    });
  });

  it("puts a second axis on the right", () => {
    const layout = placeAxes([46, 104], 600);
    expect(layout.marginLeftPx).toBe(46);
    expect(layout.marginRightPx).toBe(104);
    expect(layout.domain).toEqual([0, 1]);
    expect(layout.placements.map((p) => p.side)).toEqual(["left", "right"]);
  });

  it("stacks four axes, two a side, each outer one clear of the inner one's labels", () => {
    const layout = placeAxes([46, 46, 46, 46], 692);
    const inner = 692 - 46 - 46;
    expect(layout.marginLeftPx).toBe(46);
    expect(layout.marginRightPx).toBe(46);
    expect(layout.domain[0]).toBeCloseTo(46 / inner);
    expect(layout.domain[1]).toBeCloseTo(1 - 46 / inner);
    expect(layout.placements.map((p) => p.visible)).toEqual([true, true, true, true]);
    // The outer axes sit at the very edges of the area between the margins.
    expect(layout.placements[2]).toEqual({ side: "left", position: 0, visible: true });
    expect(layout.placements[3]).toEqual({ side: "right", position: 1, visible: true });
  });

  it("hides axes that would squeeze the lines into less than half the width", () => {
    const layout = placeAxes([46, 46, 46, 46], 360);
    expect(layout.placements.map((p) => p.visible)).toEqual([true, true, true, false]);
    expect(layout.marginRightPx).toBe(46);
  });

  it("always shows the first two", () => {
    expect(placeAxes([104, 104], 150).placements.every((p) => p.visible)).toBe(true);
  });
});
