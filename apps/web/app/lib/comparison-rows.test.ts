import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  buildComparisonRows,
  type ComparisonPosting,
  type ComparisonPrefs,
} from "./comparison-rows";

/**
 * Pure comparison-table function. Salary displays the same normalization as the SQL predicate
 * `jobWithinDesiredSalaries`; work arrangement reuses the shared verdict; indeterminate or missing data becomes
 * a clarification point.
 */

const t = jaTestInstance().t;
const locale = "ja";

const posting = (overrides: Partial<ComparisonPosting> = {}): ComparisonPosting => ({
  title: "Backend Engineer",
  baseSalary: undefined,
  remote: undefined,
  jobLocation: undefined,
  occupations: undefined,
  ...overrides,
});

const prefs = (overrides: Partial<ComparisonPrefs> = {}): ComparisonPrefs => ({
  desiredSalaries: undefined,
  desiredOfficeFrequency: undefined,
  desiredLocations: undefined,
  desiredOccupations: undefined,
  ...overrides,
});

const rowOf = (rows: ReturnType<typeof buildComparisonRows>, key: string) => {
  const row = rows.find((entry) => entry.key === key);
  if (row === undefined) throw new Error(`missing row: ${key}`);
  return row;
};

describe("buildComparisonRows annual salary normalization follows SQL", () => {
  const desired = { desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" as const }] };

  it("matches when the actual salary ceiling meets the desired minimum", () => {
    const rows = buildComparisonRows(
      t,
      locale,
      prefs(desired),
      posting({ baseSalary: { currency: "JPY", min: 5_000_000, max: 8_000_000, unit: "YEAR" } }),
    );
    const salary = rowOf(rows, "salary");
    expect(salary.verdict).toBe("inside");
    expect(salary.mine).toBe("600万円以上");
    expect(salary.theirs).toBe("500万円〜800万円");
  });

  it("rejects lower ceilings and annualizes monthly pay by multiplying by 12", () => {
    expect(
      rowOf(
        buildComparisonRows(
          t,
          locale,
          prefs(desired),
          posting({ baseSalary: { currency: "JPY", max: 5_000_000, unit: "YEAR" } }),
        ),
        "salary",
      ).verdict,
    ).toBe("outside");
    expect(
      rowOf(
        buildComparisonRows(
          t,
          locale,
          prefs(desired),
          posting({ baseSalary: { currency: "JPY", min: 400_000, max: 600_000, unit: "MONTH" } }),
        ),
        "salary",
      ).verdict,
    ).toBe("inside");
  });

  it("distinguishes incomparable hourly pay or currency mismatches from undisclosed job pay", () => {
    const hourly = posting({ baseSalary: { currency: "JPY", min: 2_000, unit: "HOUR" } });
    const otherCurrency = posting({
      baseSalary: { currency: "USD", min: 90_000, unit: "YEAR" },
    });
    const undisclosed = posting();
    expect(rowOf(buildComparisonRows(t, locale, prefs(desired), hourly), "salary").verdict).toBe(
      "unknown",
    );
    expect(
      rowOf(buildComparisonRows(t, locale, prefs(desired), otherCurrency), "salary").verdict,
    ).toBe("unknown");
    expect(
      rowOf(buildComparisonRows(t, locale, prefs(desired), undisclosed), "salary").verdict,
    ).toBe("undisclosed");
    const unset = rowOf(
      buildComparisonRows(
        t,
        locale,
        prefs(),
        posting({ baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" } }),
      ),
      "salary",
    );
    expect(unset.verdict).toBe("unknown");
    expect(unset.mine).toBe("未設定");
  });
});

describe("buildComparisonRows reuses the canonical office-frequency predicate", () => {
  it("flags an on-site job for discussion at preference level five", () => {
    const row = rowOf(
      buildComparisonRows(
        t,
        locale,
        prefs({
          desiredOfficeFrequency: { min: "remote_only", max: "office_daily_remote_ok" },
        }),
        posting({ remote: "none" }),
      ),
      "workstyle",
    );
    expect(row.verdict).toBe("confirm");
    expect(row.theirs).toBe("出社");
  });

  it("rejects on-site work for fully remote preferences and accepts unrestricted preferences", () => {
    expect(
      rowOf(
        buildComparisonRows(
          t,
          locale,
          prefs({ desiredOfficeFrequency: { min: "remote_only", max: "remote_only" } }),
          posting({ remote: "none" }),
        ),
        "workstyle",
      ).verdict,
    ).toBe("outside");
    const anyRow = rowOf(
      buildComparisonRows(t, locale, prefs(), posting({ remote: "full" })),
      "workstyle",
    );
    expect(anyRow.verdict).toBe("match");
    expect(anyRow.mine).toBe("こだわらない");
  });
});

describe("buildComparisonRows occupations and locations", () => {
  const id = "00000000-0000-4000-8000-000000000001";

  it("retains undisclosed job details even without candidate preferences", () => {
    const rows = buildComparisonRows(t, locale, prefs(), posting());
    expect(rowOf(rows, "occupation").verdict).toBe("unknown");
    expect(rowOf(rows, "location").verdict).toBe("undisclosed");
    expect(rowOf(rows, "salary").verdict).toBe("undisclosed");
    expect(rowOf(rows, "workstyle").verdict).toBe("undisclosed");
  });

  it("matches overlapping occupation ids, rejects disjoint ids and flags missing job occupations", () => {
    const desiredOccupations = [{ id, name: "Backend developer" }];
    expect(
      rowOf(
        buildComparisonRows(
          t,
          locale,
          prefs({ desiredOccupations }),
          posting({
            occupations: [{ id, name: "Backend" }],
          }),
        ),
        "occupation",
      ).verdict,
    ).toBe("match");
    expect(
      rowOf(
        buildComparisonRows(
          t,
          locale,
          prefs({ desiredOccupations }),
          posting({
            occupations: [{ id: "00000000-0000-4000-8000-000000000002", name: "SRE" }],
          }),
        ),
        "occupation",
      ).verdict,
    ).toBe("outside");
    expect(
      rowOf(
        buildComparisonRows(
          t,
          locale,
          prefs({
            desiredOccupations: [
              { id: "00000000-0000-4000-8000-000000000003", name: "Generalist" },
            ],
          }),
          posting(),
        ),
        "occupation",
      ).verdict,
    ).toBe("unknown");
  });

  it("matches regions covered by a country code, rejects others and preserves undisclosed locations", () => {
    const desiredLocations = ["JP"];
    expect(
      rowOf(
        buildComparisonRows(
          t,
          locale,
          prefs({ desiredLocations }),
          posting({ jobLocation: "JP-13" }),
        ),
        "location",
      ).verdict,
    ).toBe("match");
    expect(
      rowOf(
        buildComparisonRows(
          t,
          locale,
          prefs({ desiredLocations: ["JP-27"] }),
          posting({ jobLocation: "JP-13" }),
        ),
        "location",
      ).verdict,
    ).toBe("outside");
    expect(
      rowOf(buildComparisonRows(t, locale, prefs({ desiredLocations }), posting()), "location")
        .verdict,
    ).toBe("undisclosed");
  });

  it("matches any covered location and displays the full separated list", () => {
    const multi = posting({ jobLocations: ["JP-13", "JP-27"] });
    const row = rowOf(
      buildComparisonRows(t, locale, prefs({ desiredLocations: ["JP-27"] }), multi),
      "location",
    );
    expect(row.verdict).toBe("match");
    expect(row.theirs).toBe("東京都、大阪府");
    expect(
      rowOf(
        buildComparisonRows(t, locale, prefs({ desiredLocations: ["JP-01"] }), multi),
        "location",
      ).verdict,
    ).toBe("outside");
  });

  it("matches country-wide jobs to preferred regions symmetrically and labels the whole country", () => {
    const anywhereInJapan = posting({ jobLocations: ["JP"] });
    const row = rowOf(
      buildComparisonRows(t, locale, prefs({ desiredLocations: ["JP-13"] }), anywhereInJapan),
      "location",
    );
    expect(row.verdict).toBe("match");
    expect(row.theirs).toBe("日本（全体）");
    expect(
      rowOf(
        buildComparisonRows(t, locale, prefs({ desiredLocations: ["US"] }), anywhereInJapan),
        "location",
      ).verdict,
    ).toBe("outside");
  });
});
