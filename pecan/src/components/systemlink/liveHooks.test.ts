import { describe, expect, it } from "vitest";
import { summarizeTemps } from "./liveHooks";

describe("summarizeTemps", () => {
  it("takes min, max and average of current readings", () => {
    const summary = summarizeTemps([
      { value: 30, timestamp: 100_000 },
      { value: 40, timestamp: 99_000 },
      { value: 35, timestamp: 98_000 },
    ]);
    expect(summary).toEqual({ min: 30, max: 40, avg: 35, count: 3 });
  });

  it("leaves out thermistors that stopped reporting", () => {
    const summary = summarizeTemps([
      { value: 30, timestamp: 100_000 },
      { value: 90, timestamp: 10_000 },
    ]);
    expect(summary.max).toBe(30);
    expect(summary.count).toBe(1);
  });

  it("has nothing without readings", () => {
    expect(summarizeTemps([])).toEqual({ min: null, max: null, avg: null, count: 0 });
  });
});
