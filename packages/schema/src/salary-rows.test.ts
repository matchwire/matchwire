import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SALARY_STEP_OF_CURRENCY } from "./currency-of-country";
import {
  currenciesOfLocations,
  type DesiredSalaryRow,
  desiredSalariesSchema,
  desiredSalariesWriteSchema,
  resolveDesiredSalaryRows,
  salaryCurrencyBreakdownSchema,
  pruneSalaryRowsAfterLocationChange,
  salaryRowsAfterLocationChange,
  suggestOnDemandCurrencies,
} from "./salary-rows";

/**
 * The row-management pure functions cover the one read seam,
 * location-derived currency sets, pruning after a locations
 * edit, and the on-demand suggestion filter. The posting↔row comparison is
 * deliberately NOT here: job-search.test.ts covers its TS side
 * (`salaryWithinFacet`), db-int tests its SQL side (`jobWithinDesiredSalaries`).
 */

const row = (currency: string, min: number, max?: number): DesiredSalaryRow => ({
  currency,
  min,
  ...(max === undefined ? {} : { max }),
  unit: "YEAR",
});

describe("desiredSalariesSchema", () => {
  it("accepts unique-currency rows and rejects duplicates", () => {
    expect(
      desiredSalariesSchema.safeParse([row("JPY", 5_000_000), row("USD", 90_000)]).success,
    ).toBe(true);
    expect(
      desiredSalariesSchema.safeParse([row("JPY", 5_000_000), row("JPY", 6_000_000)]).success,
    ).toBe(false);
  });

  it("carries NO step grid — stored off-grid rows keep parsing on the read path", () => {
    // Rows written before the grid existed (free MCP integers, MONTH×12
    // legacy synthesis) must stay readable; the grid lives only on
    // desiredSalariesWriteSchema.
    expect(desiredSalariesSchema.safeParse([row("JPY", 5_050_000)]).success).toBe(true);
    expect(desiredSalariesSchema.safeParse([row("USD", 90_500)]).success).toBe(true);
  });
});

describe("desiredSalariesWriteSchema (per-currency step grid, write doors only)", () => {
  const compiled = Object.keys(SALARY_STEP_OF_CURRENCY);
  const gridArb = fc.constantFrom(...compiled).chain((currency) =>
    fc.record({
      currency: fc.constant(currency),
      k: fc.nat({ max: 500 }),
    }),
  );

  it("accepts every on-grid min (0-anchored multiples of the currency step)", () => {
    fc.assert(
      fc.property(gridArb, ({ currency, k }) => {
        const step = SALARY_STEP_OF_CURRENCY[currency]?.step ?? Number.NaN;
        const parsed = desiredSalariesWriteSchema.safeParse([row(currency, k * step)]);
        expect(parsed.success).toBe(true);
      }),
    );
  });

  it("every legacy grid point still parses (old grid ⊂ new grid — the migration-free landing)", () => {
    const oldSteps: Record<string, number> = {
      JPY: 500_000,
      CNY: 50_000,
      TWD: 100_000,
      USD: 5_000,
      GBP: 5_000,
      EUR: 5_000,
      SGD: 5_000,
      AUD: 5_000,
    };
    expect(Object.keys(oldSteps).sort()).toEqual(compiled.slice().sort());
    fc.assert(
      fc.property(gridArb, ({ currency, k }) => {
        const oldStep = oldSteps[currency] ?? Number.NaN;
        const parsed = desiredSalariesWriteSchema.safeParse([row(currency, k * oldStep)]);
        expect(parsed.success).toBe(true);
      }),
    );
  });

  it("rejects every off-grid min with a typed issue at [index, 'min']", () => {
    fc.assert(
      fc.property(
        gridArb.chain(({ currency, k }) => {
          const step = SALARY_STEP_OF_CURRENCY[currency]?.step ?? 1;
          return fc.record({
            currency: fc.constant(currency),
            min: fc.integer({ min: 1, max: step - 1 }).map((offset) => k * step + offset),
          });
        }),
        ({ currency, min }) => {
          const parsed = desiredSalariesWriteSchema.safeParse([row(currency, min)]);
          expect(parsed.success).toBe(false);
          if (parsed.success) return;
          expect(parsed.error.issues.map((issue) => issue.path)).toContainEqual([0, "min"]);
        },
      ),
    );
  });

  it("applies the same grid to the optional max, at its own [index, 'max'] path", () => {
    const step = SALARY_STEP_OF_CURRENCY.JPY?.step ?? Number.NaN;
    expect(desiredSalariesWriteSchema.safeParse([row("JPY", 5_000_000, 8_000_000)]).success).toBe(
      true,
    );
    const offGridMax = desiredSalariesWriteSchema.safeParse([
      row("JPY", 5_000_000, 8_000_000 + step / 2),
    ]);
    expect(offGridMax.success).toBe(false);
    if (!offGridMax.success) {
      expect(offGridMax.error.issues.map((issue) => issue.path)).toContainEqual([0, "max"]);
    }
  });

  it("issues one typed error per offending row index, not a blanket refusal", () => {
    const parsed = desiredSalariesWriteSchema.safeParse([
      row("JPY", 5_000_000),
      row("USD", 90_500),
    ]);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path)).toEqual([[1, "min"]]);
    }
  });

  it("uncompiled currencies stay free non-negative integers (no curated scale = no grid)", () => {
    fc.assert(
      fc.property(fc.nat({ max: 100_000_000 }), (min) => {
        expect(desiredSalariesWriteSchema.safeParse([row("KWD", min)]).success).toBe(true);
      }),
    );
  });

  it("keeps the base schema's own refusals (duplicate currencies)", () => {
    expect(
      desiredSalariesWriteSchema.safeParse([row("JPY", 5_000_000), row("JPY", 6_000_000)]).success,
    ).toBe(false);
  });
});

describe("resolveDesiredSalaryRows (16§6-1 read seam)", () => {
  it("returns the desiredSalaries rows as a fresh array — the EMPTY array stays no rows", () => {
    const rows = [row("USD", 90_000)];
    const resolved = resolveDesiredSalaryRows({ desiredSalaries: rows });
    expect(resolved).toEqual(rows);
    expect(resolved).not.toBe(rows);
    expect(resolveDesiredSalaryRows({ desiredSalaries: [] })).toEqual([]);
  });

  it("absent rows → no rows", () => {
    expect(resolveDesiredSalaryRows({})).toEqual([]);
  });
});

describe("currenciesOfLocations (16§6-4 derivation)", () => {
  it("derives from countries and region prefixes, mixed, in first-appearance order", () => {
    expect(currenciesOfLocations(["JP-13", "US"])).toEqual(["JPY", "USD"]);
    expect(currenciesOfLocations(["US-CA", "TW"])).toEqual(["USD", "TWD"]);
  });

  it("deduplicates currencies shared across entries (JP-13 + JP-27 → one JPY; CN + CN-SH → one CNY)", () => {
    expect(currenciesOfLocations(["JP-13", "JP-27"])).toEqual(["JPY"]);
    expect(currenciesOfLocations(["CN", "CN-SH"])).toEqual(["CNY"]);
  });

  it("an unlisted country contributes nothing (GB is outside the market table)", () => {
    expect(currenciesOfLocations(["GB"])).toEqual([]);
    expect(currenciesOfLocations(["GB", "JP"])).toEqual(["JPY"]);
  });

  it("empty locations → empty set", () => {
    expect(currenciesOfLocations([])).toEqual([]);
  });
});

describe("salaryRowsAfterLocationChange (16§6-4 pruning, no persisted flag)", () => {
  const jpyUsd = [row("JPY", 5_000_000), row("USD", 90_000, 140_000)];

  it("removing the last country of a currency drops that row, VALUE AND ALL", () => {
    expect(salaryRowsAfterLocationChange(jpyUsd, ["JP-13", "US"], ["JP-13"])).toEqual([
      row("JPY", 5_000_000),
    ]);
  });

  it("keeps a row while any of its countries remains (US-CA remains for USD)", () => {
    expect(
      salaryRowsAfterLocationChange(jpyUsd, ["JP-13", "US", "US-CA"], ["JP-13", "US-CA"]),
    ).toEqual(jpyUsd);
  });

  it("an on-demand row (currency never location-derived) survives a locations edit", () => {
    const withOnDemand = [...jpyUsd, row("EUR", 60_000)];
    expect(salaryRowsAfterLocationChange(withOnDemand, ["JP-13", "US"], ["JP-13"])).toEqual([
      row("JPY", 5_000_000),
      row("EUR", 60_000),
    ]);
  });

  it("no locations change → rows unchanged", () => {
    expect(salaryRowsAfterLocationChange(jpyUsd, ["JP", "US"], ["JP", "US"])).toEqual(jpyUsd);
  });
});

describe("pruneSalaryRowsAfterLocationChange (document face for the section-merge choke)", () => {
  const jpyUsd = [row("JPY", 5_000_000), row("USD", 90_000, 140_000)];

  it("locations unchanged → the SAME object (identity), set-equal reorder and widening included", () => {
    const same = { desiredLocations: ["JP", "US"], desiredSalaries: jpyUsd };
    expect(pruneSalaryRowsAfterLocationChange(["JP", "US"], same)).toBe(same);
    const reordered = { desiredLocations: ["US", "JP"], desiredSalaries: jpyUsd };
    expect(pruneSalaryRowsAfterLocationChange(["JP", "US"], reordered)).toBe(reordered);
    const widened = { desiredLocations: ["JP", "US"], desiredSalaries: jpyUsd };
    expect(pruneSalaryRowsAfterLocationChange(["JP"], widened)).toBe(widened);
  });

  it("absent desiredSalaries stays absent — the key is never materialized", () => {
    const rowless = { desiredLocations: ["JP"] };
    expect(pruneSalaryRowsAfterLocationChange(["JP", "US"], rowless)).toBe(rowless);
    expect("desiredSalaries" in pruneSalaryRowsAfterLocationChange(["JP", "US"], rowless)).toBe(
      false,
    );
  });

  it("narrowing drops the removed locations' currency row, VALUE AND ALL, and keeps on-demand rows (the AC1/AC2 inputs)", () => {
    const narrowed = pruneSalaryRowsAfterLocationChange(["JP", "US"], {
      desiredLocations: ["JP"],
      desiredSalaries: jpyUsd,
    });
    expect(narrowed.desiredSalaries).toEqual([row("JPY", 5_000_000)]);
    expect(narrowed.desiredLocations).toEqual(["JP"]);
    const withOnDemand = pruneSalaryRowsAfterLocationChange(["JP", "US"], {
      desiredLocations: ["JP"],
      desiredSalaries: [row("JPY", 5_000_000), row("GBP", 60_000)],
    });
    expect(withOnDemand.desiredSalaries).toEqual([row("JPY", 5_000_000), row("GBP", 60_000)]);
  });

  it("no previous locations derive nothing, so a row-only document keeps its rows", () => {
    const rowOnly = { desiredLocations: ["JP"], desiredSalaries: [row("USD", 90_000)] };
    expect(pruneSalaryRowsAfterLocationChange([], rowOnly)).toBe(rowOnly);
  });

  it("pruning to nothing yields an EMPTY array (the 'no salary condition' spelling), never absence", () => {
    const pruned = pruneSalaryRowsAfterLocationChange(["US"], {
      desiredLocations: ["JP"],
      desiredSalaries: [row("USD", 90_000)],
    });
    expect(pruned.desiredSalaries).toEqual([]);
  });

  it("agrees with salaryRowsAfterLocationChange on every input and never mutates its argument", () => {
    const currencies = fc.constantFrom("JP", "US", "US-CA", "JP-13", "DE", "GB", "CN");
    const rowArb = fc
      .uniqueArray(fc.constantFrom("JPY", "USD", "EUR", "GBP", "CNY"), {
        minLength: 0,
        maxLength: 5,
      })
      .map((codes) => codes.map((currency) => row(currency, 1)));
    fc.assert(
      fc.property(
        fc.array(currencies, { maxLength: 4 }),
        fc.array(currencies, { maxLength: 4 }),
        rowArb,
        (previous, next, rows) => {
          const profile = { desiredLocations: next, desiredSalaries: rows };
          const snapshot = structuredClone(profile);
          const pruned = pruneSalaryRowsAfterLocationChange(previous, profile);
          expect(pruned.desiredSalaries).toEqual(
            salaryRowsAfterLocationChange(rows, previous, next),
          );
          expect(profile).toEqual(snapshot);
          if (pruned.desiredSalaries.length === rows.length) expect(pruned).toBe(profile);
        },
      ),
    );
  });
});

describe("suggestOnDemandCurrencies (16§6-5 display-only suggestion)", () => {
  const breakdown = [
    { currency: "JPY", count: 17 },
    { currency: "USD", count: 2 },
    { currency: "EUR", count: 3 },
    { currency: "GBP", count: 0 },
  ];

  it("suggests only currencies with count > 0 that are neither derived nor already a row", () => {
    expect(suggestOnDemandCurrencies(["JP-13"], [row("JPY", 5_000_000)], breakdown)).toEqual([
      { currency: "USD", count: 2 },
      { currency: "EUR", count: 3 },
    ]);
  });

  it("excludes a derived-but-unset currency (already visible as an unset row)", () => {
    expect(suggestOnDemandCurrencies(["JP-13", "US"], [], breakdown)).toEqual([
      { currency: "EUR", count: 3 },
    ]);
  });

  it("excludes set rows and zero-count currencies; keeps the breakdown's order", () => {
    expect(suggestOnDemandCurrencies([], [row("EUR", 60_000)], breakdown)).toEqual([
      { currency: "JPY", count: 17 },
      { currency: "USD", count: 2 },
    ]);
  });

  it("the breakdown seam type parses counts as non-negative integers only", () => {
    expect(salaryCurrencyBreakdownSchema.safeParse(breakdown).success).toBe(true);
    expect(salaryCurrencyBreakdownSchema.safeParse([{ currency: "JPY", count: -1 }]).success).toBe(
      false,
    );
    expect(salaryCurrencyBreakdownSchema.safeParse([{ currency: "JPY", count: 1.5 }]).success).toBe(
      false,
    );
    expect(salaryCurrencyBreakdownSchema.safeParse([{ currency: "jpy", count: 1 }]).success).toBe(
      false,
    );
  });
});
