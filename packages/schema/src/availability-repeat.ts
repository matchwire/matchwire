import {
  addCalendarDays,
  availabilityInterval,
  calendarWeekday,
  isCalendarDate,
} from "./zoned-time";

/**
 * Expand weekly availability into discrete intervals at save time so the calendar and
 * written notes use the same rules. Store the resulting intervals without recurrence
 * metadata.
 */

export const AVAILABILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// 24:00 is a legal END on a midnight-extended grid — `zonedDateTimeToUtc`
// rolls hour 24 to the next day's 00:00; as a START it yields an empty
// interval the choke refuses.
export const AVAILABILITY_TIME_PATTERN = /^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/;
/** All-or-nothing ceiling on one expansion (an 84-day weekly window yields at most 85). */
export const MAX_OCCURRENCES = 100;
export const MAX_UNTIL_DAYS = 84;

/** The posted weekday set: JS indices 0–6, comma-separated; null = malformed. */
export function parsePostedWeekdays(value: unknown): number[] | null {
  if (typeof value !== "string" || !/^([0-6],)*[0-6]$/.test(value)) return null;
  return [...new Set(value.split(",").map(Number))].sort((a, b) => a - b);
}

export type OccurrenceExpansion =
  | { ok: true; dates: string[] }
  | { ok: false; refused: "invalid_input" | "too_many_occurrences" };

/**
 * Unfold the repeat: one occurrence per calendar day in `[date, until]` whose
 * weekday is selected. The anchor's weekday is force-unioned (the drawn
 * weekday can never be removed), `until` clamps to `[date, date+84d]`, and
 * no repeat = the single anchor occurrence. The caller has already validated
 * `date` (pattern + calendar validity); the repeat fields are validated here.
 */
export function expandOccurrenceDates(input: {
  date: string;
  repeating: boolean;
  weekdays: unknown;
  until: unknown;
}): OccurrenceExpansion {
  const dates: string[] = [];
  if (!input.repeating) {
    dates.push(input.date);
  } else {
    const postedDays = parsePostedWeekdays(input.weekdays);
    const untilRaw = input.until;
    const hasMalformedRepeatFields =
      postedDays === null ||
      typeof untilRaw !== "string" ||
      !AVAILABILITY_DATE_PATTERN.test(untilRaw) ||
      !isCalendarDate(untilRaw);
    if (hasMalformedRepeatFields) {
      return { ok: false, refused: "invalid_input" };
    }
    dates.push(...weekdayDatesInWindow(input.date, untilRaw, postedDays, true));
  }
  // The anchor weekday is always in the set, so the list is never empty;
  // the cap is a backstop for a future wider MAX_UNTIL_DAYS.
  if (dates.length > MAX_OCCURRENCES) {
    return { ok: false, refused: "too_many_occurrences" };
  }
  return { ok: true, dates };
}

/**
 * The calendar days in `[from, until]` (clamped to `[from, from+84d]`) whose
 * weekday is in `weekdays`; `unionAnchor` adds `from`'s own weekday (the
 * grid's drawn day). Shared by the grid's repeat and the written-bands
 * conversion, so "the same expansion as the weekly repeat" is one function.
 */
export function weekdayDatesInWindow(
  from: string,
  until: string,
  weekdays: readonly number[],
  unionAnchor = false,
): string[] {
  const days = new Set(unionAnchor ? [...weekdays, calendarWeekday(from)] : weekdays);
  const maxUntil = addCalendarDays(from, MAX_UNTIL_DAYS);
  let end = until;
  if (end < from) end = from;
  if (end > maxUntil) end = maxUntil;
  const dates: string[] = [];
  for (let cursor = from; cursor <= end; cursor = addCalendarDays(cursor, 1)) {
    if (days.has(calendarWeekday(cursor))) dates.push(cursor);
  }
  return dates;
}

/** The first date is the one the person drew. Only later dates can be skipped. */
export function availabilityOccurrences(
  dates: readonly string[],
  start: string,
  end: string,
  timeZone: string,
) {
  const intervals: { startsAt: Date; endsAt: Date }[] = [];
  for (const [index, date] of dates.entries()) {
    const interval = availabilityInterval(date, start, end, timeZone);
    if (interval !== null) intervals.push(interval);
    else if (index === 0) return null;
  }
  return intervals;
}
