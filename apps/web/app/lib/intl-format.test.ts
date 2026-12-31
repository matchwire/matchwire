import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "../i18n/config";
import { formatCurrency, formatDate, formatNumber, formatRelativeTime } from "./intl-format";

describe("Intl formatting boundary", () => {
  const instant = new Date("2026-08-01T23:30:00Z");

  it("renders date, number, currency and relative time for every supported locale", () => {
    const expected = {
      en: ["Aug 2, 2026", "1,234,567.89", "$90,000", "3 days ago"],
      ja: ["2026/08/02", "1,234,567.89", "$90,000", "3日前"],
      "zh-Hans": ["2026年8月2日", "1,234,567.89", "US$90,000", "3天前"],
      "zh-Hant": ["2026年8月2日", "1,234,567.89", "US$90,000", "3 天前"],
    } as const;

    for (const locale of SUPPORTED_LOCALES) {
      expect([
        formatDate(instant, "Asia/Tokyo", locale),
        formatNumber(1_234_567.89, locale),
        formatCurrency(90_000, "USD", locale, { maximumFractionDigits: 0 }),
        formatRelativeTime(-3, "day", locale, { numeric: "always" }),
      ]).toEqual(expected[locale]);
    }
  });

  it("changes the local date by zone without changing the instant", () => {
    const before = instant.toISOString();
    expect(formatDate(instant, "Asia/Tokyo", "en")).toBe("Aug 2, 2026");
    expect(formatDate(instant, "America/Los_Angeles", "en")).toBe("Aug 1, 2026");
    expect(instant.toISOString()).toBe(before);
  });

  it("keeps cached locale and option combinations isolated", () => {
    expect(formatNumber(1234.5, "en", { maximumFractionDigits: 0 })).toBe("1,235");
    expect(formatNumber(1234.5, "de", { maximumFractionDigits: 1 })).toBe("1.234,5");
    expect(formatNumber(1234.5, "en", { maximumFractionDigits: 0 })).toBe("1,235");
  });
});
