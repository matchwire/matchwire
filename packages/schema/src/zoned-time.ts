/**
 * The zone-aware CALENDAR calculus every realm shares — web's availability
 * grid, its weekly repeat, and the db's conversion of a candidate's written
 * time bands into real intervals all draw the same instants from here, and so
 * do `interview-lead-time.ts` and `candidate-report.ts`. Pure functions over
 * `Intl`, no external tz dependency. Display labels stay in the web tier; this
 * module never formats anything for a person to read.
 */

const SECOND_MS = 1000;
const DAY_MS = 86_400_000;

function formattedParts(formatter: Intl.DateTimeFormat, instant: Date) {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = Object.fromEntries(
    formatter.formatToParts(instant).map((part) => [part.type, part.value]),
  );
  return parts;
}

function offsetMs(instant: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formattedParts(formatter, instant);
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(instant.getTime() / SECOND_MS) * SECOND_MS;
}

function wallClockMs(date: string, time: string): number {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  return Date.UTC(year, month - 1, day, hour, minute);
}

/** A clock change can skip an endpoint even on a valid calendar day.
 * Date.UTC normalizes a 24:00 end to the next local midnight before comparison.
 */
function availabilityEndpoint(date: string, time: string, timeZone: string): Date | null {
  const instant = zonedDateTimeToUtc(date, time, timeZone);
  const local = instant.getTime() + offsetMs(instant, timeZone);
  return local === wallClockMs(date, time) ? instant : null;
}

export function availabilityInterval(date: string, start: string, end: string, timeZone: string) {
  const startsAt = availabilityEndpoint(date, start, timeZone);
  const endsAt = availabilityEndpoint(date, end, timeZone);
  return startsAt === null || endsAt === null ? null : { startsAt, endsAt };
}

/**
 * Interpret a `date` (YYYY-MM-DD) + `time` (HH:MM) in `timeZone` and return
 * the instant. Two-pass offset probe; on a DST boundary the first plausible
 * offset wins. Hour 24 rolls to the next day's 00:00 (a legal END on the
 * midnight-extended grid).
 */
export function zonedDateTimeToUtc(date: string, time: string, timeZone: string): Date {
  const wallClockAsUtc = wallClockMs(date, time);
  const firstGuess = wallClockAsUtc - offsetMs(new Date(wallClockAsUtc), timeZone);
  return new Date(wallClockAsUtc - offsetMs(new Date(firstGuess), timeZone));
}

/** The calendar day (`YYYY-MM-DD`) of `instant` in `timeZone`. Pure interpretation. */
export function zonedCalendarDate(instant: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formattedParts(formatter, instant);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * Pure calendar-day arithmetic on a `YYYY-MM-DD` string — no zone involved
 * (a calendar day plus N days is a calendar fact). `Date.UTC` keeps the
 * arithmetic leap-safe.
 */
export function addCalendarDays(date: string, days: number): string {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(
    d.getUTCDate(),
  ).padStart(2, "0")}`;
}

/** Whole days from `from` to `to` (both `YYYY-MM-DD`; negative when `to` is earlier) — zone-free calendar arithmetic. */
export function calendarDayDiff(from: string, to: string): number {
  const [fy = 0, fm = 1, fd = 1] = from.split("-").map(Number);
  const [ty = 0, tm = 1, td = 1] = to.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / DAY_MS);
}

/** The JS weekday (0 = Sunday … 6 = Saturday) of a `YYYY-MM-DD` calendar day — zone-free (a date has one weekday). */
export function calendarWeekday(date: string): number {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/**
 * True iff `date` (YYYY-MM-DD, pattern-checked by the caller) names a real
 * calendar day. `Date.UTC` silently rolls an impossible day over
 * (2026-02-31 → 03-03), so a form action refuses HERE — before
 * {@link zonedDateTimeToUtc} interprets the parts — or a wrong instant
 * reaches the db. Pure `Date.UTC` round-trip: the components survive iff the
 * day exists.
 */
export function isCalendarDate(date: string): boolean {
  const [year = 0, month = 0, day = 0] = date.split("-").map(Number);
  const roundtrip = new Date(Date.UTC(year, month - 1, day));
  return (
    roundtrip.getUTCFullYear() === year &&
    roundtrip.getUTCMonth() === month - 1 &&
    roundtrip.getUTCDate() === day
  );
}
