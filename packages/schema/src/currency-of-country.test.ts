import { describe, expect, it } from "vitest";
import { CURRENCY_OF_COUNTRY, SALARY_STEP_OF_CURRENCY, salaryStepOf } from "./currency-of-country";
import { COUNTRY_CODES } from "./region-catalog";

/**
 * The static country → currency table must name a currency for every country
 * code in COUNTRY_CODES. Adding a code without a table entry fails here.
 */

describe("CURRENCY_OF_COUNTRY coverage", () => {
  it("has exactly the codes of COUNTRY_CODES as its keys", () => {
    expect(Object.keys(CURRENCY_OF_COUNTRY).sort()).toEqual([...COUNTRY_CODES].sort());
  });

  it("holds exactly the four market pairs", () => {
    expect(CURRENCY_OF_COUNTRY).toEqual({ CN: "CNY", JP: "JPY", TW: "TWD", US: "USD" });
  });
});

describe("SALARY_STEP_OF_CURRENCY / salaryStepOf", () => {
  it("compiles all four market currencies plus the retained legacy bands (steps at 1/5)", () => {
    expect(SALARY_STEP_OF_CURRENCY.JPY).toEqual({
      min: 3_000_000,
      max: 20_000_000,
      step: 100_000,
    });
    expect(SALARY_STEP_OF_CURRENCY.USD).toEqual({ min: 40_000, max: 300_000, step: 1_000 });
    expect(SALARY_STEP_OF_CURRENCY.CNY).toEqual({ min: 100_000, max: 2_000_000, step: 10_000 });
    expect(SALARY_STEP_OF_CURRENCY.TWD).toEqual({ min: 400_000, max: 5_000_000, step: 20_000 });
    expect(Object.keys(SALARY_STEP_OF_CURRENCY).sort()).toEqual([
      "AUD",
      "CNY",
      "EUR",
      "GBP",
      "JPY",
      "SGD",
      "TWD",
      "USD",
    ]);
  });

  it("every entry is a positive, min <= max, step-consistent range in a known currency shape", () => {
    for (const [currency, entry] of Object.entries(SALARY_STEP_OF_CURRENCY)) {
      expect(currency).toMatch(/^[A-Z]{3}$/);
      expect(entry.min).toBeGreaterThan(0);
      expect(entry.step).toBeGreaterThan(0);
      expect(entry.min).toBeLessThanOrEqual(entry.max);
      // The 0-anchored write grid passes through the band floor: every value
      // the band can name is a plain multiple of the step.
      expect(entry.min % entry.step).toBe(0);
      expect((entry.max - entry.min) % entry.step).toBe(0);
    }
  });

  it("every legacy step is an integer multiple of the new step (the old grid embeds in the new)", () => {
    // The retired 5x steps, hardcoded on purpose: the table itself no longer
    // carries them, and the migration-free landing rests on every value the
    // OLD select could store staying valid on the NEW grid.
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
    expect(Object.keys(oldSteps).sort()).toEqual(Object.keys(SALARY_STEP_OF_CURRENCY).sort());
    for (const [currency, oldStep] of Object.entries(oldSteps)) {
      const entry = SALARY_STEP_OF_CURRENCY[currency];
      expect(entry, currency).toBeDefined();
      expect(oldStep % (entry?.step ?? Number.NaN), currency).toBe(0);
    }
  });

  it("salaryStepOf: compiled → entry; uncompiled → undefined (free-input fallback, no fabricated digits)", () => {
    expect(salaryStepOf("JPY")).toEqual(SALARY_STEP_OF_CURRENCY.JPY);
    expect(salaryStepOf("TWD")).toEqual(SALARY_STEP_OF_CURRENCY.TWD);
    expect(salaryStepOf("KWD")).toBeUndefined();
    expect(salaryStepOf("IDR")).toBeUndefined();
  });
});
