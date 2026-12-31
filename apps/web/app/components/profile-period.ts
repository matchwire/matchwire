import type { TFunction } from "i18next";

/**
 * ISO partial-precision (`YYYY` / `YYYY-MM` / `YYYY-MM-DD`)
 * period helpers for the profile workspace. The selects only express year
 * and month; a stored `YYYY-MM-DD` rounds to year-month for display and is
 * saved as `YYYY-MM` ONLY when its own entry is confirmed (other entries
 * stay untouched). Year-only values round-trip as `YYYY`.
 */

export type YearMonthParts = { year?: number; month?: number };

export function parseIsoParts(value: string | undefined): YearMonthParts {
  if (value === undefined) return {};
  const match = /^(\d{4})(?:-(\d{2})(?:-\d{2})?)?$/.exec(value);
  if (match === null) return {};
  const year = Number(match[1]);
  const month = match[2] === undefined ? undefined : Number(match[2]);
  return month === undefined ? { year } : { year, month };
}

export function formatIsoParts(parts: YearMonthParts): string | undefined {
  if (parts.year === undefined) return undefined;
  if (parts.month === undefined) return String(parts.year);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}`;
}

/** Formats year-month or year precision; returns undefined without a parseable year. */
export function yearMonthText(t: TFunction, value: string | undefined): string | undefined {
  const parts = parseIsoParts(value);
  if (parts.year === undefined) return undefined;
  if (parts.month === undefined) return t("profile:editor.period.yearOnly", { year: parts.year });
  return t("profile:editor.period.yearMonth", { year: parts.year, month: parts.month });
}

/** Formats a period; a missing start is invalid and a missing end means current. */
export function periodText(
  t: TFunction,
  startDate: string | undefined,
  endDate: string | undefined,
): string | undefined {
  const start = yearMonthText(t, startDate);
  if (start === undefined) return undefined;
  const end = yearMonthText(t, endDate) ?? t("profile:editor.period.present");
  return t("profile:editor.period.range", { start, end });
}

/** Comparable month index; open starts count from January, open ends to December. */
function monthKey(parts: YearMonthParts, openMonth: number): number | undefined {
  if (parts.year === undefined) return undefined;
  return parts.year * 12 + (parts.month ?? openMonth) - 1;
}

function durationText(months: number, t: TFunction) {
  const years = Math.floor(months / 12);
  const rest = months % 12;
  return years > 0
    ? rest > 0
      ? t("profile:editor.period.durationYearsMonths", { years, months: rest })
      : t("profile:editor.period.durationYears", { years })
    : t("profile:editor.period.durationMonths", { months: rest });
}

/**
 * Formats aggregate tenure for one company from the earliest start to the
 * latest end. Any open-ended entry makes the group current. `now` is injectable
 * for deterministic tests.
 */
export function tenureText(
  t: TFunction,
  entries: ReadonlyArray<{ startDate?: string; endDate?: string }>,
  now: Date = new Date(),
): string | undefined {
  let from: YearMonthParts | undefined;
  for (const entry of entries) {
    const parts = parseIsoParts(entry.startDate);
    const key = monthKey(parts, 1);
    if (key === undefined) continue;
    if (from === undefined || key < (monthKey(from, 1) as number)) from = parts;
  }
  if (from === undefined) return undefined;
  const current = entries.some((entry) => parseIsoParts(entry.endDate).year === undefined);
  let to: YearMonthParts | undefined;
  if (current) {
    to = { year: now.getFullYear(), month: now.getMonth() + 1 };
  } else {
    for (const entry of entries) {
      const parts = parseIsoParts(entry.endDate);
      const key = monthKey(parts, 12);
      if (key === undefined) continue;
      if (to === undefined || key > (monthKey(to, 12) as number)) to = parts;
    }
  }
  if (to === undefined) return undefined;
  const months = (monthKey(to, 12) as number) - (monthKey(from, 1) as number);
  let duration: string;
  if (months < 1) {
    duration = t("profile:editor.period.durationUnderMonth");
  } else {
    duration = durationText(months, t);
  }
  const fromText = yearMonthText(t, formatIsoParts(from)) as string;
  const toText = current
    ? t("profile:editor.period.present")
    : (yearMonthText(t, formatIsoParts(to)) as string);
  return t("profile:editor.work.tenure", { from: fromText, to: toText, duration });
}
