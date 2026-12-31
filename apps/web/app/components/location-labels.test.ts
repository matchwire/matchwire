import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  countryDisplayName,
  jobLocationsLabel,
  locationPreferenceLabel,
  regionLabel,
} from "./location-labels";

/**
 * Country names resolve from the generated market catalog with minimal
 * product overrides, such as the shorter Japanese US label; region names
 * resolve from the hand-written `regionName` catalog. Codes outside the
 * market vocabulary keep their raw-code fallbacks so stored values stay
 * displayable.
 */

const i18n = jaTestInstance();
const t = i18n.t.bind(i18n);

describe("countryDisplayName", () => {
  it("prefers the Japanese catalog override for US over the Intl country name", () => {
    expect(countryDisplayName(t, "ja", "US")).toBe("アメリカ");
  });

  it("resolves the market names from the generated catalog", () => {
    expect(countryDisplayName(t, "ja", "JP")).toBe("日本");
    expect(countryDisplayName(t, "ja", "CN")).toBe("中国");
    expect(countryDisplayName(t, "ja", "TW")).toBe("台湾");
  });

  it("the override and generated name are locale-scoped, never resolved through t's active locale", () => {
    expect(countryDisplayName(t, "en", "US")).toBe("United States");
    expect(countryDisplayName(t, "en", "TW")).toBe("Taiwan");
  });

  it("falls back to the raw code outside the market catalog (stored legacy values stay visible)", () => {
    expect(countryDisplayName(t, "ja", "DE")).toBe("DE");
    expect(countryDisplayName(t, "en", "GB")).toBe("GB");
  });
});

describe("regionLabel", () => {
  it("resolves regions of every market from the regionName catalog", () => {
    expect(regionLabel(t, "JP-13")).toBe("東京都");
    expect(regionLabel(t, "CN-BJ")).toBe("北京市");
    expect(regionLabel(t, "TW-TPE")).toBe("台北市");
    expect(regionLabel(t, "US-CA")).toBe("カリフォルニア州");
  });

  it("returns the raw code for a region outside the catalog", () => {
    expect(regionLabel(t, "GB-ENG")).toBe("GB-ENG");
  });
});

describe("locationPreferenceLabel", () => {
  it("uses regionName catalog labels for Tokyo and California", () => {
    expect(locationPreferenceLabel(t, "ja", "JP-13")).toBe("東京都");
    expect(locationPreferenceLabel(t, "ja", "US-CA")).toBe("カリフォルニア州");
  });

  it("labels country entries as covering the whole country", () => {
    expect(locationPreferenceLabel(t, "ja", "US")).toBe("アメリカ（全体）");
    expect(locationPreferenceLabel(t, "ja", "JP")).toBe("日本（全体）");
  });

  it("keeps the raw-code fallback for an out-of-market region", () => {
    expect(locationPreferenceLabel(t, "ja", "GB-ENG")).toBe("GB-ENG");
  });
});

describe("jobLocationsLabel", () => {
  it("joins resolved names with list separators and indicates whole-country coverage", () => {
    expect(jobLocationsLabel(t, "ja", { jobLocations: ["JP-13", "JP-27"] })).toBe("東京都・大阪府");
    expect(jobLocationsLabel(t, "ja", { jobLocations: ["JP", "US-CA"] })).toBe(
      "日本（全体）・カリフォルニア州",
    );
  });

  it("handles legacy jobLocation as a one-element list", () => {
    expect(jobLocationsLabel(t, "ja", { jobLocation: "JP-13" })).toBe("東京都");
    // The list wins over a stale single value (jobLocationsOf).
    expect(jobLocationsLabel(t, "ja", { jobLocation: "JP-13", jobLocations: ["JP-27"] })).toBe(
      "大阪府",
    );
  });

  it("returns null for undisclosed locations so callers choose the wording", () => {
    expect(jobLocationsLabel(t, "ja", {})).toBeNull();
  });
});
