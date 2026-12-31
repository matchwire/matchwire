import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  currencyDisplayName,
  currencyOptions,
  salaryAmountLabel,
  salaryRangeLabel,
} from "./salary-labels";

/**
 * JPY renders through the catalog's units of 10,000 yen adaptation (display-layer only — contract values stay
 * raw integers); every other currency renders through `Intl.NumberFormat`. No conversion exists.
 */

const t = jaTestInstance().t;

describe("currencyDisplayName / currencyOptions", () => {
  it("resolves the four market currencies from the generated catalog", () => {
    expect(currencyDisplayName(t, "ja", "TWD")).toBe("新台湾ドル");
    expect(currencyOptions(t, "ja")).toEqual([
      ["CNY", "CNY（中国人民元）"],
      ["JPY", "JPY（日本円）"],
      ["TWD", "TWD（新台湾ドル）"],
      ["USD", "USD（米ドル）"],
    ]);
  });

  it("resolves the requested locale rather than t's active locale", () => {
    expect(currencyDisplayName(t, "en", "TWD")).toBe("New Taiwan Dollar");
  });

  it("returns undefined for a code outside the narrowed catalog (stored EUR keeps its raw code)", () => {
    expect(currencyDisplayName(t, "ja", "EUR")).toBeUndefined();
    expect(currencyDisplayName(t, "ja", "SLE")).toBeUndefined();
  });
});

describe("salaryAmountLabel", () => {
  it("formats JPY through the catalog in units of ten thousand yen (500 units)", () => {
    expect(salaryAmountLabel(t, "ja", "JPY", 5_000_000)).toBe("500万円");
    expect(salaryAmountLabel(t, "ja", "JPY", 20_000_000)).toBe("2,000万円");
  });

  it("preserves fractional units when yen is not a multiple of 10,000 (555.5 units)", () => {
    expect(salaryAmountLabel(t, "ja", "JPY", 5_555_000)).toBe("555.5万円");
  });

  it("USD renders via Intl.NumberFormat currency style ($90,000)", () => {
    expect(salaryAmountLabel(t, "ja", "USD", 90_000)).toBe("$90,000");
  });

  it("EUR/GBP render via Intl with their own symbols (no hardcoded table)", () => {
    expect(salaryAmountLabel(t, "en", "GBP", 45_000)).toBe("£45,000");
    expect(salaryAmountLabel(t, "en", "EUR", 60_000)).toBe("€60,000");
  });

  it("an uncompiled currency still formats through Intl (KWD 20,000)", () => {
    const label = salaryAmountLabel(t, "en", "KWD", 20_000);
    expect(label).toContain("20,000");
    expect(label).toContain("KWD");
  });
});

describe("salaryRangeLabel formats desired annual ranges for comparisons and main content", () => {
  it("shows an open-ended minimum of nine million yen", () => {
    expect(salaryRangeLabel(t, "ja", { currency: "JPY", min: 9_000_000 })).toBe("900万円〜");
  });

  it("shows the range from nine to twelve million yen", () => {
    expect(salaryRangeLabel(t, "ja", { currency: "JPY", min: 9_000_000, max: 12_000_000 })).toBe(
      "900万円〜1,200万円",
    );
  });

  it("uses salaryAmountLabel currency formatting for non-JPY rows", () => {
    expect(salaryRangeLabel(t, "ja", { currency: "USD", min: 90_000, max: 120_000 })).toBe(
      "$90,000〜$120,000",
    );
  });
});
