import { CURRENCY_OF_COUNTRY } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { formatCurrency, formatNumber } from "../lib/intl-format";

const JPY_PER_MAN_YEN = 10_000;

/**
 * Salary display labels. Contract values remain raw currency-unit integers.
 * Ten-thousand-yen notation is a JPY-only catalog adaptation; other currencies
 * use `Intl.NumberFormat`. Currency names come from the generated
 * `salary:currencyName.<CODE>` catalog (ADR-0152), so SSR and client never
 * consult different engine ICU data. There is no symbol table or conversion.
 */

const resolved = (value: string, key: string): string | undefined =>
  value === "" || value === key ? undefined : value;

/**
 * The currency's generated catalog name, or `undefined` when the requested
 * locale has no name for it (callers fall back to the bare code).
 */
export function currencyDisplayName(
  t: TFunction,
  locale: string,
  code: string,
): string | undefined {
  const key = `currencyName.${code}`;
  const name = resolved(t(`salary:${key}`, { lng: locale, fallbackLng: false }), key);
  return name === code ? undefined : name;
}

/** Unique schema currencies in code order, named by the generated catalog. */
export function currencyOptions(
  t: TFunction,
  locale: string,
): ReadonlyArray<readonly [string, string]> {
  const codes = [...new Set(Object.values(CURRENCY_OF_COUNTRY))].sort();
  return codes.map((code) => {
    const name = currencyDisplayName(t, locale, code);
    const optionLabel = name === undefined ? code : t("jobs:editor.currencyOption", { code, name });
    return [code, optionLabel] as const;
  });
}

/**
 * Display-compat label for a stored currency missing from the market
 * options: the currency selects prepend exactly one option so a
 * saved EUR keeps its selection instead of blanking; picking a listed
 * currency drops it. `undefined` when the current value is already listed.
 */
export function legacyCurrencyLabel(
  t: TFunction,
  locale: string,
  options: ReadonlyArray<readonly [string, string]>,
  current: string,
): string | undefined {
  if (options.some(([code]) => code === current)) return undefined;
  return currencyDisplayName(t, locale, current) ?? current;
}

/**
 * One desired-salary row as a min/max range label, `salaryAmountLabel`-based
 * so the candidate room's comparison table column and the body's desired salary line share
 * the same formatting. In Japanese, `900万円〜` means at least 9 million yen and
 * `900万円〜1,200万円` means 9 to 12 million yen (separators from the salary catalog).
 */
export function salaryRangeLabel(
  t: TFunction,
  locale: string,
  row: { currency: string; min: number; max?: number },
): string {
  const min = salaryAmountLabel(t, locale, row.currency, row.min);
  if (row.max === undefined) return t("salary:rangeFrom", { min });
  return t("salary:range", {
    min,
    max: salaryAmountLabel(t, locale, row.currency, row.max),
  });
}

/**
 * Formats one amount. JPY uses the catalog's ten-thousand-yen adaptation while
 * retaining raw yen for locales that prefer plain rendering. Other currencies
 * use `Intl.NumberFormat` currency style.
 */
export function salaryAmountLabel(
  t: TFunction,
  locale: string,
  currency: string,
  value: number,
): string {
  if (currency === "JPY") {
    return t("salary:amountManYen", {
      amount: formatNumber(value / JPY_PER_MAN_YEN, locale),
      yen: formatNumber(value, locale),
    });
  }
  try {
    return formatCurrency(value, currency, locale, { maximumFractionDigits: 0 });
  } catch {
    // A malformed currency code (never stored, but this is display code):
    // fall back to the raw pair rather than throwing mid-render.
    return `${value} ${currency}`;
  }
}
