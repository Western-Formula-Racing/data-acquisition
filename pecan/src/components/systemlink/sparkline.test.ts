import { describe, expect, it } from "vitest";
import { bucketSamples, sparkRange, toSparkPoints } from "./sparkline";

describe("bucketSamples", () => {
  it("averages each slice, placing the point at its samples' average time", () => {
    const samples = [
      { timestamp: 0, value: 1 },
      { timestamp: 4, value: 3 },
      { timestamp: 6, value: 10 },
    ];
    expect(bucketSamples(samples, 5)).toEqual([
      { t: 2, value: 2 },
      { t: 6, value: 10 },
    ]);
  });

  it("keeps finished slices the same as the window moves on", () => {
    const samples = Array.from({ length: 100 }, (_, i) => ({ timestamp: 1000 + i * 37, value: Math.sin(i) }));
    const early = bucketSamples(samples.slice(3, 70), 200);
    const later = bucketSamples(samples.slice(20, 100), 200);
    // Slices fully inside both ranges are identical, so the line only slides.
    const inBoth = early.filter((p) => p.t > 1000 + 20 * 37 + 200 && p.t < 1000 + 69 * 37 - 200);
    expect(inBoth.length).toBeGreaterThan(2);
    for (const p of inBoth) expect(later).toContainEqual(p);
  });

  it("skips gaps and bad values", () => {
    const samples = [
      { timestamp: 1, value: 4 },
      { timestamp: 2, value: Number.NaN },
      { timestamp: 91, value: 6 },
    ];
    expect(bucketSamples(samples, 10).map((b) => b.value)).toEqual([4, 6]);
  });
});

describe("sparkRange", () => {
  it("uses a fixed range as given", () => {
    expect(sparkRange([5, 6], [0, 1])).toEqual([0, 1]);
  });

  it("fits the data in steps of half minSpan, no tighter than minSpan", () => {
    expect(sparkRange([51, 52], undefined, 10)).toEqual([45, 55]);
    expect(sparkRange([58, 59], undefined, 10)).toEqual([55, 65]);
    expect(sparkRange([53, 54], undefined, 10)).toEqual([50, 60]);
    expect(sparkRange([0, 398], undefined, 20)).toEqual([0, 400]);
  });

  it("doesn't move for small changes", () => {
    expect(sparkRange([396.2, 398.9], undefined, 20)).toEqual(sparkRange([395.1, 399.7], undefined, 20));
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
