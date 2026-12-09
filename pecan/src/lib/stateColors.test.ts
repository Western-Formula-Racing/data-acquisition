import { describe, expect, it } from "vitest";
import { stateColor, stateColors } from "./stateColors";

const VCU = { 0: "START", 1: "PRECHARGE_ENABLE", 2: "PRECHARGE_OK", 3: "STARTUP_DELAY", 4: "DRIVE", 5: "PRECHARGE_ERROR", 6: "DEVICE_FAULT" };
const BMS = { 1: "Idle", 2: "Precharge", 3: "HVActive", 4: "Charging", 5: "Balancing", 6: "Balance Complete", 7: "Fault" };

describe("stateColors", () => {
  it("gives every VCU state its own colour", () => {
    const colors = stateColors(VCU);
    expect(new Set(colors.values()).size).toBe(7);
  });

  it("keeps the families: faults red, driving green, starting grey", () => {
    const colors = stateColors(VCU);
    expect(colors.get(5)).toBe("#ef4444");
    expect(colors.get(6)).toBe("#be123c");
    expect(colors.get(4)).toBe("#22c55e");
    expect(colors.get(0)).toBe("#64748b");
    expect(colors.get(1)).toBe("#d97706");
  });

  it("tells Charging from Precharge and Balancing from Balance Complete", () => {
    const colors = stateColors(BMS);
    expect(new Set(colors.values()).size).toBe(7);
    expect(colors.get(4)).toBe("#0ea5e9");
    expect(colors.get(2)).toBe("#d97706");
  });

  it("falls back to a fixed colour for unnamed values", () => {
    const colors = stateColors(null);
    expect(stateColor(colors, 3)).toBe(stateColor(colors, 3));
    expect(stateColor(colors, 3)).not.toBe(stateColor(colors, 4));
  });
});
