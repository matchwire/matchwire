/**
 * The single display-formatting boundary. Callers must supply the
 * active locale; instant dates also require the effective IANA time zone.
 */

const dateTimeCache = new Map<string, Intl.DateTimeFormat>();
const numberCache = new Map<string, Intl.NumberFormat>();
const relativeTimeCache = new Map<string, Intl.RelativeTimeFormat>();

function cacheKey(locale: string, options: object): string {
  return JSON.stringify([locale, Object.entries(options).sort(([a], [b]) => a.localeCompare(b))]);
}

function dateTimeFormat(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = cacheKey(locale, options);
  let formatter = dateTimeCache.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, options);
    dateTimeCache.set(key, formatter);
  }
  return formatter;
}

function numberFormat(locale: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = cacheKey(locale, options);
  let formatter = numberCache.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, options);
    numberCache.set(key, formatter);
  }
  return formatter;
}

export function formatDate(
  instant: Date | number,
  timeZone: string,
  locale: string,
  options: Omit<
    Intl.DateTimeFormatOptions,
    | "timeZone"
    | "timeStyle"
    | "hour"
    | "minute"
    | "second"
    | "fractionalSecondDigits"
    | "dayPeriod"
    | "timeZoneName"
    | "hour12"
    | "hourCycle"
  > = { dateStyle: "medium" },
): string {
  return dateTimeFormat(locale, { ...options, timeZone }).format(instant);
}

export function formatNumber(
  value: number | bigint,
  locale: string,
  options: Intl.NumberFormatOptions = {},
): string {
  return numberFormat(locale, options).format(value);
}

export function formatCurrency(
  value: number | bigint,
  currency: string,
  locale: string,
  options: Intl.NumberFormatOptions = {},
): string {
  return numberFormat(locale, { ...options, style: "currency", currency }).format(value);
}

export function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  locale: string,
  options: Intl.RelativeTimeFormatOptions = {},
): string {
  const key = cacheKey(locale, options);
  let formatter = relativeTimeCache.get(key);
  if (formatter === undefined) {
    formatter = new Intl.RelativeTimeFormat(locale, options);
    relativeTimeCache.set(key, formatter);
  }
  const result = formatter.format(value, unit);
  // Japanese Intl inserts a typographic space between the number and day unit, unlike the product's established
  // compact label. Preserve localized words and grammar while normalizing only that gap.
  return locale.startsWith("ja") ? result.replace(/(\p{Number})\s+(?=\p{Letter})/gu, "$1") : result;
}

/**
 * Today's LOCAL calendar date in the machine `YYYY-MM-DD` form — the
 * `<input type="date">` default value seam (sv-SE is the locale whose date
 * format IS that machine form). Not display formatting: the value feeds a
 * form control, so it takes no locale.
 */
export function todayDateInputValue(): string {
  return new Date().toLocaleDateString("sv-SE");
}

/**
 * The LOCAL calendar date `months` months from now, in the same machine
 * `YYYY-MM-DD` form — the timing-decline presets' (six months or one year later) value seam.
 * JS `setMonth` overflow (Jan 31 + 1month) is accepted: the preset is a
 * coarse suggestion the date input shows and the human can adjust.
 */
export function dateInputValueMonthsFromNow(months: number): string {
  const date = new Date();
  date.setMonth(date.getMonth() + months);
  return date.toLocaleDateString("sv-SE");
}
