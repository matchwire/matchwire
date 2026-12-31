/**
 * Use fixed ISO 3166-1 country and ISO 4217 currency codes for the four supported markets
 * so self-hosted deployments need no currency lookup.
 */
export const CURRENCY_OF_COUNTRY: Readonly<Record<string, string>> = {
  CN: "CNY",
  JP: "JPY",
  TW: "TWD",
  US: "USD",
};

/** Curated annual-salary band and step for one compiled currency (raw units). */
export interface SalaryStepEntry {
  /** Band floor, in raw currency units. */
  readonly min: number;
  /** Band ceiling, in raw currency units. */
  readonly max: number;
  /**
   * Grid unit, in raw currency units: the desired-salary write grid
   * (`desiredSalariesWriteSchema`, anchored at 0) and the row UI's input
   * increment both read this value.
   */
  readonly step: number;
}

/**
 * Curated salary bands per COMPILED currency, in raw currency units. The contract stores raw integers; units of
 * ¥10,000 are a JPY-only display concern. Compiled on demand like `REGION_CATALOG`: an uncompiled currency is NOT a
 * gap — {@link salaryStepOf} returns `undefined`, the row UI falls back to a free integer input instead of
 * inventing digits for a currency whose salary scale nobody curated, and the write grid does not apply. The four
 * market currencies are always compiled; the remaining entries stay for stored rows in formerly listed currencies
 * (display compatibility — a saved EUR row keeps its curated step).
 *
 * Table invariants (pinned by tests): `step > 0`, `min <= max`, `min % step === 0` (the 0-anchored write grid
 * passes through the band floor) and `(max - min) % step === 0`.
 */
export const SALARY_STEP_OF_CURRENCY: Readonly<Record<string, SalaryStepEntry>> = {
  JPY: { min: 3_000_000, max: 20_000_000, step: 100_000 },
  CNY: { min: 100_000, max: 2_000_000, step: 10_000 },
  TWD: { min: 400_000, max: 5_000_000, step: 20_000 },
  USD: { min: 40_000, max: 300_000, step: 1_000 },
  GBP: { min: 30_000, max: 250_000, step: 1_000 },
  EUR: { min: 35_000, max: 250_000, step: 1_000 },
  SGD: { min: 50_000, max: 350_000, step: 1_000 },
  AUD: { min: 60_000, max: 350_000, step: 1_000 },
};

/**
 * The one lookup seam the row UI uses: a compiled currency's select range,
 * or `undefined` for the free-input fallback (never a fabricated default —
 * currency magnitudes span 3-digit KWD to 9-digit IDR annual salaries).
 */
export function salaryStepOf(currency: string): SalaryStepEntry | undefined {
  return SALARY_STEP_OF_CURRENCY[currency];
}
