import { describe, expect, it } from "vitest";
import { countryCodeSchema, regionCodeSchema } from "./location";
import { COUNTRY_CODES, REGION_CATALOG } from "./region-catalog";

describe("COUNTRY_CODES", () => {
  it("holds exactly the four target markets", () => {
    expect(COUNTRY_CODES).toEqual(["CN", "JP", "TW", "US"]);
  });

  it("every code satisfies countryCodeSchema", () => {
    for (const code of COUNTRY_CODES) {
      expect(countryCodeSchema.safeParse(code).success, code).toBe(true);
    }
  });
});

describe("REGION_CATALOG", () => {
  it("curates exactly the market countries, with the fixed region counts", () => {
    expect(Object.keys(REGION_CATALOG).sort()).toEqual([...COUNTRY_CODES].sort());
    expect(REGION_CATALOG.JP).toHaveLength(47);
    expect(REGION_CATALOG.CN).toHaveLength(31);
    expect(REGION_CATALOG.TW).toHaveLength(22);
    expect(REGION_CATALOG.US).toHaveLength(51);
  });

  it("every region code satisfies regionCodeSchema and is prefixed by its country key", () => {
    for (const [country, regions] of Object.entries(REGION_CATALOG)) {
      for (const { code } of regions) {
        expect(regionCodeSchema.safeParse(code).success, code).toBe(true);
        expect(code.startsWith(`${country}-`), `${code} under ${country}`).toBe(true);
      }
    }
  });

  it("JP holds the 47 prefectures JP-01..JP-47 in code order, each with a group", () => {
    const jp = REGION_CATALOG.JP;
    expect(jp).toBeDefined();
    expect(jp?.map((r) => r.code)).toEqual(
      Array.from({ length: 47 }, (_, i) => `JP-${String(i + 1).padStart(2, "0")}`),
    );
    for (const region of jp ?? []) {
      expect(region.group).toBeDefined();
    }
    // The v6 mock's 7 traditional region groups, contiguous and in order.
    expect([...new Set(jp?.map((r) => r.group))]).toEqual([
      "hokkaido-tohoku",
      "kanto",
      "chubu",
      "kinki",
      "chugoku",
      "shikoku",
      "kyushu-okinawa",
    ]);
    // Group boundaries, exactly as the mock's REGIONS draws them.
    const groupOf = new Map(jp?.map((r) => [r.code, r.group]));
    expect(groupOf.get("JP-01")).toBe("hokkaido-tohoku");
    expect(groupOf.get("JP-07")).toBe("hokkaido-tohoku");
    expect(groupOf.get("JP-08")).toBe("kanto");
    expect(groupOf.get("JP-14")).toBe("kanto");
    expect(groupOf.get("JP-15")).toBe("chubu");
    expect(groupOf.get("JP-23")).toBe("chubu");
    expect(groupOf.get("JP-24")).toBe("kinki");
    expect(groupOf.get("JP-30")).toBe("kinki");
    expect(groupOf.get("JP-31")).toBe("chugoku");
    expect(groupOf.get("JP-35")).toBe("chugoku");
    expect(groupOf.get("JP-36")).toBe("shikoku");
    expect(groupOf.get("JP-39")).toBe("shikoku");
    expect(groupOf.get("JP-40")).toBe("kyushu-okinawa");
    expect(groupOf.get("JP-47")).toBe("kyushu-okinawa");
  });

  it("the regions of CN, TW and US are flat (no group) and sorted in code order", () => {
    for (const country of ["CN", "TW", "US"]) {
      const regions = REGION_CATALOG[country] ?? [];
      for (const region of regions) {
        expect(region.group, region.code).toBeUndefined();
      }
      const codes = regions.map((r) => r.code);
      expect(codes, country).toEqual([...codes].sort());
    }
  });

  it("US carries DC but no outlying territory; CN carries no TW/HK/MO", () => {
    const us = new Set(REGION_CATALOG.US?.map((r) => r.code));
    expect(us.has("US-DC")).toBe(true);
    for (const territory of ["US-AS", "US-GU", "US-MP", "US-PR", "US-UM", "US-VI"]) {
      expect(us.has(territory), territory).toBe(false);
    }
    const cn = new Set(REGION_CATALOG.CN?.map((r) => r.code));
    for (const excluded of ["CN-TW", "CN-HK", "CN-MO"]) {
      expect(cn.has(excluded), excluded).toBe(false);
    }
  });

  it("region codes are unique within each country", () => {
    for (const [country, regions] of Object.entries(REGION_CATALOG)) {
      expect(new Set(regions.map((r) => r.code)).size, country).toBe(regions.length);
    }
  });
});
