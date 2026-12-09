import { describe, expect, it } from "vitest";
import type { DbcSignalRef } from "../../utils/canProcessor";
import { searchSignals } from "./signalSearch";

const signal = (msgID: string, messageName: string, signalName: string): DbcSignalRef => ({
  msgID,
  messageName,
  signalName,
  unit: "",
  min: 0,
  max: 0,
});

const SIGNALS = [
  signal("0x0A5", "M165_Motor_Position_Info", "INV_Motor_Speed"),
  signal("0x0B0", "M176_Fast_Info", "INV_Fast_Motor_Speed"),
  signal("0x7D2", "VCU_State_Info", "Throttle"),
  signal("0x7D2", "VCU_State_Info", "Brake_Percent"),
  signal("0x7E8", "VCU_Front_IMU_1", "Front_Accel_X"),
];

const names = (list: DbcSignalRef[]) => list.map((s) => s.signalName);

describe("searchSignals", () => {
  it("lists everything for an empty search", () => {
    expect(searchSignals(SIGNALS, "  ")).toEqual(SIGNALS);
  });

  it("matches every word, in any order, ignoring case", () => {
    expect(names(searchSignals(SIGNALS, "speed motor"))).toEqual(["INV_Motor_Speed", "INV_Fast_Motor_Speed"]);
    expect(names(searchSignals(SIGNALS, "THROTTLE"))).toEqual(["Throttle"]);
  });

  it("finds signals by message name and by CAN ID in hex or decimal", () => {
    expect(names(searchSignals(SIGNALS, "vcu_state"))).toEqual(["Throttle", "Brake_Percent"]);
    expect(names(searchSignals(SIGNALS, "0x7e8"))).toEqual(["Front_Accel_X"]);
    expect(names(searchSignals(SIGNALS, "165"))).toEqual(["INV_Motor_Speed"]);
  });

  it("puts signals named like the search before ones that only match their message", () => {
    const list = [signal("0x100", "Brake_Info", "Pressure"), signal("0x200", "Other", "Brake_Temp")];
    expect(names(searchSignals(list, "brake"))).toEqual(["Brake_Temp", "Pressure"]);
  });
});
