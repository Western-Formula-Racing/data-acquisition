import { describe, expect, it } from "vitest";
import { accumulatorLayoutFrom } from "./AccumulatorTypes";

const sig = (msgID: string, signalName: string) => ({ msgID, messageName: "", signalName, unit: "", min: 0, max: 0 });

describe("accumulatorLayoutFrom", () => {
  it("reads the MOBO layout: M1_Cell1 and M1_Therm1", () => {
    const layout = accumulatorLayoutFrom([
      sig("0x3E9", "M1_Cell1"),
      sig("0x3E9", "M1_Cell2"),
      sig("0x3EF", "M1_Cell28"),
      sig("0x3F0", "M1_Therm1"),
      sig("0x3F5", "M2_Cell1"),
      sig("0x426", "MinTemp"),
      sig("0x426", "MaxTemp"),
      sig("0x0A5", "INV_Motor_Speed"),
    ]);
    expect(layout.modules.map((m) => m.id)).toEqual(["M1", "M2"]);
    expect(layout.modules[0].cells).toHaveLength(28);
    expect(layout.modules[0].cells[1]).toEqual({ msgId: "0x3E9", signalName: "M1_Cell2" });
    expect(layout.modules[0].cells[5]).toBeNull();
    expect(layout.modules[0].thermistors).toEqual([{ msgId: "0x3F0", signalName: "M1_Therm1" }]);
    expect(layout.packMaxTemp).toEqual({ msgId: "0x426", signalName: "MaxTemp" });
    expect(layout.packMinTemp).toEqual({ msgId: "0x426", signalName: "MinTemp" });
  });

  it("reads the older TORCH layout: M1_Cell1_Voltage and M1_Thermistor1", () => {
    const layout = accumulatorLayoutFrom([sig("0x3EE", "M1_Cell1_Voltage"), sig("0x407", "M1_Thermistor18")]);
    expect(layout.modules[0].cells[0]).toEqual({ msgId: "0x3EE", signalName: "M1_Cell1_Voltage" });
    expect(layout.modules[0].thermistors).toHaveLength(18);
    expect(layout.packMaxTemp).toBeNull();
  });

  it("has no modules when the DBC has no accumulator signals", () => {
    expect(accumulatorLayoutFrom([sig("0x0A5", "INV_Motor_Speed")]).modules).toEqual([]);
  });
});
