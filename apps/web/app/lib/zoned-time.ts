/**
 * Zoned-time helpers for the scheduling availability surfaces. Pure functions over `Intl` — no external
 * dependency. Every timezone INTERPRETATION a person reads (labels, week boundaries) happens here; the
 * calendar calculus itself (form input → instant, calendar-day arithmetic) lives in
 * `@matchwire/schema`, shared with the db's conversion of written time bands, and is
 * re-exported below.
 */

import { zonedDateTimeToUtc } from "@matchwire/schema";

export {
  addCalendarDays,
  calendarDayDiff,
  calendarWeekday,
  isCalendarDate,
  zonedCalendarDate,
  zonedDateTimeToUtc,
} from "@matchwire/schema";

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday … 6 = Saturday. */
  weekdayIndex: number;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function partsByType(formatter: Intl.DateTimeFormat, instant: Date) {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = Object.fromEntries(
    formatter.formatToParts(instant).map((part) => [part.type, part.value]),
  );
  return parts;
}

function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = partsByType(formatter, instant);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekdayIndex: WEEKDAY_INDEX[parts.weekday ?? ""] ?? 0,
  };
}

/**
 * The instant of THIS week's Monday 00:00 in `timeZone` (week starts Monday — research 14 §6.5-6). The
 * single source of the calendar surfaces' week anchor.
 */
export function weekStartOf(now: Date, timeZone: string): Date {
  const p = zonedParts(now, timeZone);
  const daysSinceMonday = (p.weekdayIndex + 6) % 7;
  const monday = new Date(Date.UTC(p.year, p.month - 1, p.day));
  monday.setUTCDate(monday.getUTCDate() - daysSinceMonday);
  const iso = `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(
    monday.getUTCDate(),
  ).padStart(2, "0")}`;
  return zonedDateTimeToUtc(iso, "00:00", timeZone);
}

/**
 * "7/16(木)" (Thu) and "2020/1/1(水)" (Wed) when the instant's year, read in the display
 * zone, differs from `now`'s year in that zone (the `formatZonedShortDate`
 * rule, so the two abbreviations flip on the same wall-clock boundary). The
 * year rides where the locale's own numeric date puts it (ja "2020/1/1",
 * en "1/1/2020"): the parts of ONE `Intl` render, joined with "/" because the
 * same-year shape is hand-joined too.
 */
function dateLabel(instant: Date, timeZone: string, locale: string, now: Date): string {
  const sameYear = zonedParts(instant, timeZone).year === zonedParts(now, timeZone).year;
  const formatter = new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(sameYear ? {} : { year: "numeric" }),
    month: "numeric",
    day: "numeric",
    weekday: "short",
  });
  const parts = formatter.formatToParts(instant);
  const date = parts
    .filter((part) => part.type === "year" || part.type === "month" || part.type === "day")
    .map((part) => part.value)
    .join("/");
  const weekday = parts.find((part) => part.type === "weekday")?.value ?? "";
  return `${date}(${weekday})`;
}

function timeLabel(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(instant);
}

/**
 * The generic zone-aware date-time label — the drop-in
 * replacement for the naive zone-less, locale-hardcoded `toLocaleString`
 * pattern: same dateStyle medium + timeStyle short shape, but interpreted
 * in an EXPLICIT zone and the CURRENT locale. Any `toLocaleString` without
 * a `timeZone` in a component is a regression this module exists to prevent.
 */
export function formatZonedDateTime(instant: Date, timeZone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(instant);
}

/**
 * Short arrival-date label:
 * a same-year instant renders month/day only ("7/16" — no time), a
 * cross-year instant carries the year ("2025/12/3"-equivalent per locale).
 * Both sides of the comparison are read in the DISPLAY `timeZone`, so the
 * year boundary flips exactly when
 * the zone's wall clock does. `now` is injectable for tests only.
 */
export function formatZonedShortDate(
  instant: Date,
  timeZone: string,
  locale: string,
  now: Date = new Date(),
): string {
  const sameYear = zonedParts(instant, timeZone).year === zonedParts(now, timeZone).year;
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(sameYear ? {} : { year: "numeric" }),
    month: "numeric",
    day: "numeric",
  }).format(instant);
}

/** Minutes since local midnight of `instant` in `timeZone` — the grid's vertical axis. */
export function zonedMinutesOfDay(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  return p.hour * 60 + p.minute;
}

/**
 * Narrow weekday labels in the CURRENT locale, JS-indexed (0 = Sunday … 6 =
 * Saturday), derived from a fixed reference week through `Intl` — never a
 * hard-coded weekday array (the no-grid tripwire's other half).
 */
export function narrowWeekdayLabels(locale: string): string[] {
  const formatter = new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "narrow" });
  // 2024-01-07 was a Sunday; index i formats Sunday + i days.
  return Array.from({ length: 7 }, (_, i) => formatter.format(new Date(Date.UTC(2024, 0, 7 + i))));
}

/**
 * The toolbar's visible-range label ("8月17日〜23日" for August 17–23): composed
 * from two `Intl` single-date renders — Chrome's ja `formatRange` collapses
 * a long-month range to "08/17～08/23", losing the canonical shape, so the
 * pieces use the locale’s range separator (the `formatSlotLabel` joiner).
 * A same-month end renders day-only; the year is implied by the 12-week
 * horizon.
 */
export function formatZonedDateRange(
  start: Date,
  end: Date,
  timeZone: string,
  locale: string,
  separator: string,
): string {
  const startLabel = new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "long",
    day: "numeric",
  }).format(start);
  const sameMonth =
    zonedParts(start, timeZone).month === zonedParts(end, timeZone).month &&
    zonedParts(start, timeZone).year === zonedParts(end, timeZone).year;
  const endLabel = new Intl.DateTimeFormat(
    locale,
    sameMonth ? { timeZone, day: "numeric" } : { timeZone, month: "long", day: "numeric" },
  ).format(end);
  return `${startLabel}${separator}${endLabel}`;
}

/** "19:00" — the wall time of `instant` in `timeZone` (the block/card time label). */
export function formatZonedTime(instant: Date, timeZone: string): string {
  return timeLabel(instant, timeZone);
}

function sameZonedDay(a: Date, b: Date, timeZone: string): boolean {
  const pa = zonedParts(a, timeZone);
  const pb = zonedParts(b, timeZone);
  return pa.year === pb.year && pa.month === pb.month && pa.day === pb.day;
}

/**
 * "7/16 (Thu) 19:00-21:00" — the slot label interpreted in `timeZone` (weekday name follows `locale`; the mock's
 * `slotLabel` shape). An open-ended interval (`endsAt: null`) renders the start only; an interval crossing
 * local midnight repeats the date on the end side. A date in another year than `now` (both read in
 * `timeZone`) carries its year — "2020/1/1(水)10:00" (Wed) — on whichever side crosses; `now` is injectable
 * for tests only. Both realms' slot copy comes through here, so the rule has one home.
 */
export function formatSlotLabel(
  startsAt: Date,
  endsAt: Date | null,
  timeZone: string,
  locale: string,
  separator: string,
  now: Date = new Date(),
): string {
  const start = `${dateLabel(startsAt, timeZone, locale, now)}${timeLabel(startsAt, timeZone)}`;
  if (endsAt === null) return start;
  const end = sameZonedDay(startsAt, endsAt, timeZone)
    ? timeLabel(endsAt, timeZone)
    : `${dateLabel(endsAt, timeZone, locale, now)}${timeLabel(endsAt, timeZone)}`;
  return `${start}${separator}${end}`;
}
