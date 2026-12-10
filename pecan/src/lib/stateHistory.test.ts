import { beforeEach, describe, expect, it } from "vitest";
import { dataStore } from "./DataStore";
import { appendChanges, getStateChanges, startStateHistory } from "./stateHistory";

describe("appendChanges", () => {
  it("keeps only changes of value, and only what's new", () => {
    const samples = [
      { timestamp: 1, value: 0 },
      { timestamp: 2, value: 0 },
      { timestamp: 3, value: 4 },
      { timestamp: 4, value: undefined },
      { timestamp: 5, value: 4 },
      { timestamp: 6, value: 0 },
    ];
    expect(appendChanges([], samples, -Infinity)).toEqual([
      { timestamp: 1, value: 0 },
      { timestamp: 3, value: 4 },
      { timestamp: 6, value: 0 },
    ]);
    expect(appendChanges([{ timestamp: 1, value: 0 }], samples, 2)).toEqual([
      { timestamp: 1, value: 0 },
      { timestamp: 3, value: 4 },
      { timestamp: 6, value: 0 },
    ]);
  });

  it("returns the same array when nothing changed", () => {
    const changes = [{ timestamp: 1, value: 4 }];
    expect(appendChanges(changes, [{ timestamp: 2, value: 4 }], 1)).toBe(changes);
  });

  it("drops the oldest past the cap", () => {
    const samples = Array.from({ length: 10 }, (_, i) => ({ timestamp: i, value: i % 2 }));
    expect(appendChanges([], samples, -Infinity, 3).map((c) => c.timestamp)).toEqual([7, 8, 9]);
  });
});

describe("startStateHistory", () => {
  const lanes = [{ label: "VCU", title: "VCU state", candidates: [{ msgID: "0x7D2", signalName: "State" }] }];
  const vcu = (timestamp: number, state: number) =>
    dataStore.ingestMessage({
      msgID: "0x7D2",
      messageName: "VCU_State_Info",
      data: { State: { sensorReading: state, unit: "" } },
      rawData: "",
      timestamp,
    });

  beforeEach(() => dataStore.clear("live"));

  it("records changes as they arrive, and forgets them when live data is cleared", () => {
    const t0 = Date.now() - 10_000;
    vcu(t0, 0);
    startStateHistory(lanes);
    vcu(t0 + 100, 0);
    vcu(t0 + 200, 1);
    vcu(t0 + 300, 4);
    vcu(t0 + 400, 4);
    expect(getStateChanges("0x7D2", "State")).toEqual([
      { timestamp: t0, value: 0 },
      { timestamp: t0 + 200, value: 1 },
      { timestamp: t0 + 300, value: 4 },
    ]);
    dataStore.clear("live");
    expect(getStateChanges("0x7D2", "State")).toEqual([]);
    vcu(t0 + 500, 6);
    expect(getStateChanges("0x7D2", "State")).toEqual([{ timestamp: t0 + 500, value: 6 }]);
  });
});
