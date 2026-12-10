import { describe, expect, it } from "vitest";
import { liveCollectionStart } from "./timelineBounds";

describe("liveCollectionStart", () => {
  it("starts at the oldest sample while it's all inside the window", () => {
    expect(liveCollectionStart(1_000, 30_000, 60_000)).toBe(1_000);
  });

  it("starts at the window's edge when a slow message holds older samples", () => {
    expect(liveCollectionStart(1_000, 100_000, 60_000)).toBe(40_000);
  });

  it("reaches back into the cold store", () => {
    expect(liveCollectionStart(1_000, 100_000, 60_000, 5_000)).toBe(5_000);
    expect(liveCollectionStart(null, null, 60_000, 5_000)).toBe(5_000);
  });

  it("has no start without data", () => {
    expect(liveCollectionStart(null, null, 60_000)).toBeNull();
  });
});
