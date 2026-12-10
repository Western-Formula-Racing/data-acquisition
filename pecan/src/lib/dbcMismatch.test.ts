import { describe, expect, it } from "vitest";
import type { TelemetrySample } from "./DataStore";
import { findUnknownMessages } from "./dbcMismatch";

const sample = (msgID: string, messageName: string, timestamp: number) =>
  [msgID, { msgID, messageName, data: {}, rawData: "", timestamp } as TelemetrySample] as const;

describe("findUnknownMessages", () => {
  it("lists messages the DBC doesn't have, newest first", () => {
    const latest = new Map([
      sample("0x0A5", "M165_Motor_Position_Info", 100_000),
      sample("0x800", "Unknown_CAN_0x800", 99_000),
      sample("0x7DD", "Unknown_CAN_0x7DD", 100_000),
    ]);
    expect(findUnknownMessages(latest).map((m) => m.msgID)).toEqual(["0x7DD", "0x800"]);
  });

  it("forgets ones that stopped arriving", () => {
    const latest = new Map([sample("0x0A5", "M165", 200_000), sample("0x800", "Unknown_CAN_0x800", 100_000)]);
    expect(findUnknownMessages(latest, 60_000)).toEqual([]);
  });

  it("ignores PECAN's own rows", () => {
    const latest = new Map([sample("__car_link__", "Unknown_CAN___car_link__", 100_000)]);
    expect(findUnknownMessages(latest)).toEqual([]);
  });
});
