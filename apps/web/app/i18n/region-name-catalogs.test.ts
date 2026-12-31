import { REGION_CATALOG, SUPPORTED_LOCALES, type SupportedLocale } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import enLocations from "../locales/en/locations.json";
import jaLocations from "../locales/ja/locations.json";
import zhHansLocations from "../locales/zh-Hans/locations.json";
import zhHantLocations from "../locales/zh-Hant/locations.json";

type RegionNames = Readonly<Record<string, string>>;

const locationsByLocale = {
  en: enLocations,
  ja: jaLocations,
  "zh-Hans": zhHansLocations,
  "zh-Hant": zhHantLocations,
} as const satisfies Record<SupportedLocale, { readonly regionName: RegionNames }>;

const catalogCodes = Object.values(REGION_CATALOG)
  .flatMap((regions) => regions.map((region) => region.code))
  .sort();

describe("regionName catalogs", () => {
  it.each(SUPPORTED_LOCALES)("%s regionName keys equal the catalog exactly", (locale) => {
    const actual: RegionNames = locationsByLocale[locale].regionName;
    expect(Object.keys(actual).sort()).toEqual(catalogCodes);
  });
});
