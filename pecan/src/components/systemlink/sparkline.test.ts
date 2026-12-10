import { describe, expect, it } from "vitest";
import { bucketSamples, sparkRange, toSparkPoints } from "./sparkline";

describe("bucketSamples", () => {
  it("averages each slice of the window", () => {
    const samples = [
      { timestamp: 0, value: 1 },
      { timestamp: 4, value: 3 },
      { timestamp: 6, value: 10 },
    ];
    expect(bucketSamples(samples, 0, 10, 2)).toEqual([
      { t: 2.5, value: 2 },
      { t: 7.5, value: 10 },
    ]);
  });

  it("skips empty slices and samples outside the window", () => {
    const samples = [
      { timestamp: -5, value: 99 },
      { timestamp: 1, value: 4 },
      { timestamp: 9, value: 6 },
      { timestamp: 11, value: 99 },
    ];
    expect(bucketSamples(samples, 0, 10, 5).map((b) => b.value)).toEqual([4, 6]);
  });

  it("puts a sample at the very end in the last slice", () => {
    expect(bucketSamples([{ timestamp: 10, value: 1 }], 0, 10, 4)).toEqual([{ t: 8.75, value: 1 }]);
  });
});

describe("sparkRange", () => {
  it("uses a fixed range as given", () => {
    expect(sparkRange([5, 6], [0, 1])).toEqual([0, 1]);
  });

  it("fits the data, but no tighter than minSpan", () => {
    expect(sparkRange([50, 51], undefined, 10)).toEqual([45.5, 55.5]);
    expect(sparkRange([0, 400], undefined, 10)).toEqual([0, 400]);
  });

  it("has nothing to draw without data", () => {
    expect(sparkRange([])).toBeNull();
  });
});

describe("toSparkPoints", () => {
  it("scales into the box and clamps outliers", () => {
    const points = toSparkPoints(
      [
        { t: 0, value: 0 },
        { t: 5, value: 0.5 },
        { t: 10, value: 2 },
      ],
      0,
      10,
      [0, 1],
    );
    expect(points).toEqual([
      { x: 0, y: 0 },
      { x: 0.5, y: 0.5 },
      { x: 1, y: 1 },
    ]);
  });
});
