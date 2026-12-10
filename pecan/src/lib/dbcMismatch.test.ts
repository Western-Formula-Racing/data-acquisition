import { describe, expect, it } from "vitest";
import type { TelemetrySample } from "./DataStore";
import { findMissingMessages, findUnknownMessages } from "./dbcMismatch";
import { dbcMessagesFrom, type DbcMessageRef } from "../utils/canProcessor";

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

describe("findMissingMessages", () => {
  const dbc: DbcMessageRef[] = [
    { msgID: "0x3EF", messageName: "MOBO_M1V7", sender: "MOBO", cycleTimeMs: null },
    { msgID: "0x3E9", messageName: "MOBO_M1V1", sender: "MOBO", cycleTimeMs: null },
    { msgID: "0x425", messageName: "MOBO_PackStatus", sender: "MOBO", cycleTimeMs: null },
    { msgID: "0x0A5", messageName: "M165_Motor_Position_Info", sender: "INV", cycleTimeMs: 10 },
    { msgID: "0x0C2", messageName: "M194_Read_Write_Param_Response", sender: "INV", cycleTimeMs: 0 },
    { msgID: "0x18E", messageName: "Charger_Status", sender: "ELCON", cycleTimeMs: null },
    { msgID: "0x700", messageName: "Spare", sender: "Vector__XXX", cycleTimeMs: null },
  ];

  it("lists what an active sender's DBC entry has but never sent", () => {
    const latest = new Map([sample("0x3EF", "MOBO_M1V7", 100_000), sample("0x0A5", "M165", 100_000)]);
    expect(findMissingMessages(dbc, latest, 0).map((m) => m.messageName)).toEqual(["MOBO_M1V1", "MOBO_PackStatus"]);
  });

  it("skips quiet senders, on-request messages and messages with no sender", () => {
    const latest = new Map([sample("0x0A5", "M165", 100_000)]);
    expect(findMissingMessages(dbc, latest, 0)).toEqual([]);
  });

  it("waits until it has listened long enough for slow messages", () => {
    const latest = new Map([sample("0x3EF", "MOBO_M1V7", 100_000)]);
    expect(findMissingMessages(dbc, latest, 50_000, 60_000)).toEqual([]);
    expect(findMissingMessages(dbc, latest, null)).toEqual([]);
  });

  it("doesn't count a sender as active from a message that stopped long ago", () => {
    const latest = new Map([sample("0x3EF", "MOBO_M1V7", 10_000), sample("0x0A5", "M165", 100_000)]);
    expect(findMissingMessages(dbc, latest, 0, 60_000)).toEqual([]);
  });
});

describe("dbcMessagesFrom", () => {
  it("reads senders and cycle times", () => {
    const text = `VERSION ""
BU_: INV VCU
BO_ 193 M193_Read_Write_Param_Command: 8 VCU
 SG_ Param : 0|16@1+ (1,0) [0|65535] "" INV
BO_ 165 M165_Motor_Position_Info: 8 INV
 SG_ Angle : 0|16@1+ (0.1,0) [0|360] "deg" VCU
BA_DEF_ BO_  "GenMsgCycleTime" INT 0 100000;
BA_ "GenMsgCycleTime" BO_ 193 0;
BA_ "GenMsgCycleTime" BO_ 165 10;
`;
    expect(dbcMessagesFrom(text)).toEqual([
      { msgID: "0x0C1", messageName: "M193_Read_Write_Param_Command", sender: "VCU", cycleTimeMs: 0 },
      { msgID: "0x0A5", messageName: "M165_Motor_Position_Info", sender: "INV", cycleTimeMs: 10 },
    ]);
  });
});
