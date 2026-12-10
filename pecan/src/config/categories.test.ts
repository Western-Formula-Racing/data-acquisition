import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CATEGORY,
  DEFAULT_CATEGORY_CONFIG,
  SYSTEM_CATEGORY,
  determineCategory,
  getAllCategoryNames,
  getCategoryColor,
  getCategoryConfigString,
  getCategoryRank,
  saveCategories,
  updateCategories,
} from "./categories";

describe("categories config", () => {
  it("parses valid categories with ranges and ids", () => {
    updateCategories([
      "POWER,bg-red-500,256,257",
      "BMS,bg-green-500,300-302",
    ].join("\n"));

    expect(determineCategory("256")).toBe("POWER");
    expect(determineCategory("301")).toBe("BMS");
  });

  it("ignores comments and empty lines", () => {
    updateCategories([
      "# comment",
      "",
      "// comment 2",
      "CORE,bg-blue-500,10",
    ].join("\n"));

    expect(getAllCategoryNames()).toEqual(["CORE"]);
  });

  it("falls back to default for unknown or invalid ids", () => {
    updateCategories("CORE,bg-blue-500,10");
    expect(determineCategory("99999")).toBe(DEFAULT_CATEGORY.name);
    expect(determineCategory("not-an-id")).toBe(DEFAULT_CATEGORY.name);
  });

  it("supports hex and decimal msg ids", () => {
    updateCategories("TEST,bg-yellow-500,26");
    expect(determineCategory("26")).toBe("TEST");
    expect(determineCategory("0x1A")).toBe("TEST");
  });

  it("uses explicit category override", () => {
    updateCategories("POWER,bg-red-500,256");
    expect(determineCategory("256", "MANUAL")).toBe("MANUAL");
  });

  it("returns configured color and fallback color", () => {
    updateCategories("POWER,bg-red-500,256");
    expect(getCategoryColor("POWER")).toBe("bg-red-500");
    expect(getCategoryColor("UNKNOWN")).toBe(DEFAULT_CATEGORY.color);
  });

  it("stores and returns raw config text", () => {
    const cfg = "A,bg-a,1\nB,bg-b,2";
    updateCategories(cfg);
    expect(getCategoryConfigString()).toBe(cfg);
  });

  it("skips invalid lines that are too short", () => {
    updateCategories([
      "broken",
      "VALID,bg-cyan-500,100",
    ].join("\n"));

    expect(getAllCategoryNames()).toEqual(["VALID"]);
  });

  it("reads hex IDs and ranges, and DBC-style extended IDs", () => {
    updateCategories([
      "INV,bg-emerald-600,0x0A0-0x0B1",
      "CHARGER,bg-amber-600,0x98FF50E5",
    ].join("\n"));
    expect(determineCategory("0x0A0")).toBe("INV");
    expect(determineCategory("0x0B1")).toBe("INV");
    expect(determineCategory("0x0B2")).toBe(DEFAULT_CATEGORY.name);
    // The Dashboard's IDs drop the extended flag the DBC writes in bit 31.
    expect(determineCategory("0x18FF50E5")).toBe("CHARGER");
  });

  it("handles a wide range without listing every ID", () => {
    updateCategories("J1939,bg-lime-600,0x18000000-0x18FFFFFF");
    expect(determineCategory("0x18FEF100")).toBe("J1939");
  });

  it("uses the first matching line", () => {
    updateCategories("PDM,bg-indigo-500,0x7D1\nVCU,bg-sky-600,0x7D0-0x7D2");
    expect(determineCategory("0x7D1")).toBe("PDM");
    expect(determineCategory("0x7D2")).toBe("VCU");
  });

  it("puts PECAN's own rows in SYSTEM", () => {
    updateCategories(DEFAULT_CATEGORY_CONFIG);
    expect(determineCategory("__car_link__")).toBe(SYSTEM_CATEGORY.name);
    expect(determineCategory("__link_throughput__")).toBe(SYSTEM_CATEGORY.name);
    expect(determineCategory("__car_pi__")).toBe(SYSTEM_CATEGORY.name);
    expect(getCategoryColor(SYSTEM_CATEGORY.name)).toBe(SYSTEM_CATEGORY.color);
  });

  it("sorts in config order, then SYSTEM, then uncategorised", () => {
    updateCategories("B,bg-red-500,2\nA,bg-sky-500,1");
    expect(getCategoryRank("B")).toBe(0);
    expect(getCategoryRank("A")).toBe(1);
    expect(getCategoryRank(SYSTEM_CATEGORY.name)).toBe(2);
    expect(getCategoryRank(DEFAULT_CATEGORY.name)).toBe(3);
  });

  it("groups the team DBC's messages by default", () => {
    updateCategories(DEFAULT_CATEGORY_CONFIG);
    const expected: Record<string, string> = {
      "0x067": "STEERING",
      "0x0A5": "INVERTER",
      "0x0C0": "INV CMD",
      "0x202": "BMS",
      "0x425": "BMS",
      "0x3E9": "ACCU",
      "0x424": "ACCU",
      "0x1806E5F4": "CHARGER",
      "0x7D0": "VCU",
      "0x7D2": "VCU",
      "0x7D4": "PDM",
      "0x7E0": "SENSORS",
      "0x7E9": "IMU",
      "0x7E6": "APPS CAL",
      "0x4B0": "BASE",
    };
    for (const [id, name] of Object.entries(expected)) {
      expect(determineCategory(id), id).toBe(name);
    }
  });

  describe("saving", () => {
    afterEach(() => {
      localStorage.clear();
      updateCategories(DEFAULT_CATEGORY_CONFIG);
    });

    it("keeps an edit in this browser", () => {
      saveCategories("MINE,bg-pink-600,1");
      expect(localStorage.getItem("pecan:categories")).toBe("MINE,bg-pink-600,1");
      expect(getAllCategoryNames()).toEqual(["MINE"]);
    });

    it("forgets the saved copy when it matches the defaults", () => {
      saveCategories("MINE,bg-pink-600,1");
      saveCategories(DEFAULT_CATEGORY_CONFIG);
      expect(localStorage.getItem("pecan:categories")).toBeNull();
      expect(getCategoryConfigString()).toBe(DEFAULT_CATEGORY_CONFIG);
    });
  });
});
