import { SUPPORTED_LOCALES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { jaTestInstance, localeTestInstance } from "../i18n/test-instance";
import {
  type ExternalPublicationRefusalReason,
  externalPublicationRefusalText,
  externalPublishItemLabels,
  officeFrequencyJobLabel,
  salaryLabel,
} from "./job-labels";

const t = jaTestInstance().t;

describe("salaryLabel unit rendering", () => {
  it("shows full yen amounts for English annual and monthly pay", () => {
    const en = localeTestInstance("en").t;
    expect(salaryLabel(en, { min: 5_000_000, max: 12_345_000 }, "en")).toBe(
      "¥5,000,000–¥12,345,000",
    );
    expect(salaryLabel(en, { currency: "JPY", min: 5_000_000, unit: "YEAR" }, "en")).toBe(
      "from ¥5,000,000",
    );
    expect(salaryLabel(en, { max: 305_000, unit: "MONTH" }, "en")).toBe("Monthly up to ¥305,000");
    expect(salaryLabel(en, { min: 1_500, unit: "HOUR" }, "en")).toBe("Hourly from 1,500 yen");
  });

  it('renders the Japanese annual band byte-identically for unit "YEAR" and for an absent unit', () => {
    const expected = "800万円〜1,200万円";
    expect(salaryLabel(t, { min: 8_000_000, max: 12_000_000 }, "ja")).toBe(expected);
    expect(salaryLabel(t, { min: 8_000_000, max: 12_000_000, unit: "YEAR" }, "ja")).toBe(expected);
    expect(salaryLabel(t, { min: 8_000_000, unit: "YEAR" }, "ja")).toBe("800万円〜");
    expect(salaryLabel(t, { max: 12_000_000 }, "ja")).toBe("〜1,200万円");
  });

  it('renders unit "MONTH" as monthly pay in tens of thousands of yen in Japanese', () => {
    expect(salaryLabel(t, { min: 300_000, max: 500_000, unit: "MONTH" }, "ja")).toBe(
      "月給30万円〜50万円",
    );
    expect(salaryLabel(t, { min: 300_000, unit: "MONTH" }, "ja")).toBe("月給30万円〜");
  });

  it('renders unit "HOUR" as hourly pay in whole yen in Japanese', () => {
    expect(salaryLabel(t, { min: 1_500, max: 2_000, unit: "HOUR" }, "ja")).toBe(
      "時給1,500円〜2,000円",
    );
    expect(salaryLabel(t, { max: 2_000, unit: "HOUR" }, "ja")).toBe("時給〜2,000円");
  });

  it("returns null when no band is disclosed, regardless of unit", () => {
    expect(salaryLabel(t, undefined, "ja")).toBeNull();
    expect(salaryLabel(t, { unit: "HOUR" }, "ja")).toBeNull();
  });
});

describe("salaryLabel non-JPY Intl delegation", () => {
  it("renders JPY byte-identically whether the currency is explicit or absent", () => {
    const expected = "800万円〜1,200万円";
    expect(salaryLabel(t, { currency: "JPY", min: 8_000_000, max: 12_000_000 }, "ja")).toBe(
      expected,
    );
    expect(salaryLabel(t, { min: 8_000_000, max: 12_000_000 }, "ja")).toBe(expected);
  });

  it("renders USD amounts through Intl currency style — without yen scaling", () => {
    expect(salaryLabel(t, { currency: "USD", min: 90_000, max: 120_000 }, "en")).toBe(
      "$90,000〜$120,000",
    );
    expect(salaryLabel(t, { currency: "USD", min: 90_000 }, "en")).toBe("$90,000〜");
    expect(salaryLabel(t, { currency: "USD", min: 90_000 }, "en")).not.toContain("万円");
  });

  it("keeps the monthly or hourly prefix around a non-JPY band", () => {
    expect(salaryLabel(t, { currency: "USD", min: 8_000, unit: "MONTH" }, "en")).toBe(
      "月給$8,000〜",
    );
    expect(salaryLabel(t, { currency: "USD", min: 60, unit: "HOUR" }, "en")).toBe("時給$60〜");
  });

  it("keeps ja JPY exact while grouping every locale through its active notation", () => {
    expect(salaryLabel(t, { currency: "JPY", min: 8_000_000, max: 12_000_000 }, "ja")).toBe(
      "800万円〜1,200万円",
    );
    expect(salaryLabel(t, { currency: "JPY", min: 12_345_000 }, "zh-Hans")).toContain("1,234.5");
    expect(salaryLabel(t, { currency: "JPY", min: 12_345_000 }, "zh-Hant")).toContain("1,234.5");
  });
});

const REFUSALS = [
  "job_not_found",
  "job_not_published",
  "invalid_instant",
  "original_date_changed",
  "version_ceiling",
  "authority_refused",
] as const satisfies readonly ExternalPublicationRefusalReason[];

describe("externalPublishItemLabels", () => {
  it.each(SUPPORTED_LOCALES)("renders every item and every refusal non-empty in %s", (locale) => {
    const tl = localeTestInstance(locale).t;
    for (const label of Object.values(externalPublishItemLabels(tl))) expect(label).not.toBe("");
    for (const reason of REFUSALS) expect(externalPublicationRefusalText(tl, reason)).not.toBe("");
  });

  it("keeps the Japanese item labels and refusals byte-identical", () => {
    expect(externalPublishItemLabels(t)).toEqual({
      employer_name: "募集者の氏名・名称",
      employer_address: "募集主の住所",
      employer_contact: "問い合わせ先",
      work_content: "業務内容",
      place_of_work: "就業場所",
      wage: "賃金",
      japan_work_location: "日本国内の勤務地",
    });
    expect(
      Object.fromEntries(
        REFUSALS.map((reason) => [reason, externalPublicationRefusalText(t, reason)]),
      ),
    ).toEqual({
      job_not_found: "送信内容に不備があります。",
      job_not_published: "市場に公開すると掲載できます。",
      invalid_instant: "元の掲載日は今日以前、募集期限は今日以降の日付にしてください。",
      original_date_changed:
        "元の掲載日は変更できません。ページを再読み込みしてやり直してください。",
      version_ceiling: "この許可はこれ以上変更できません。",
      authority_refused: "この操作を行う権限がありません。サインインし直してください。",
    });
  });
});

describe("officeFrequencyJobLabel without an office-frequency range", () => {
  it("falls back to the three-value remote label, echoing a value outside the table", () => {
    expect(officeFrequencyJobLabel(t, { remote: "full" })).toBe("フルリモート");
    expect(officeFrequencyJobLabel(t, { remote: "hybrid" })).toBe("一部リモート");
    expect(officeFrequencyJobLabel(t, { remote: "none" })).toBe("出社");
    expect(officeFrequencyJobLabel(t, { remote: "sometimes" as never })).toBe("sometimes");
  });

  it("returns null when neither value is disclosed", () => {
    expect(officeFrequencyJobLabel(t, {})).toBeNull();
  });
});
