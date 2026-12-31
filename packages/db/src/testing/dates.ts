/**
 * Shared relative-date helpers for real-clock integration tests (ADR-0140). A FIXED calendar
 * date that must be "in the future" expires the
 * moment the real clock passes it and turns every PR red at once —
 * derive such dates from the run's clock instead. `pnpm dates:check` is the
 * gate that keeps future date literals, and fixed "today" literals within
 * fourteen days of the run, out of the real-clock lanes.
 */

/**
 * A slot start `daysAhead` days in the future at a FIXED 05:00Z time of day.
 * Send-time re-reads and expiry checks fail closed on already-started slots,
 * so seeds must stay in the future on EVERY run — an absolute calendar date
 * here expires and silently turns deliveries into permanent skips. The pinned
 * time of day keeps zone-formatting assertions deterministic
 * (05:00 UTC = 14:00 JST).
 */
export function futureSlotStart(daysAhead: number): Date {
  const date = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  date.setUTCHours(5, 0, 0, 0);
  return date;
}

/**
 * Noon UTC on `now`'s calendar day — the instant to freeze the clock at
 * (`vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(...)`) before
 * placing a slot relative to the END of the UTC day. The default lead time's
 * boundary is the next UTC midnight, and "a minute before that instant" is
 * in the future only while more than a minute of the day remains: on the
 * real clock the placement falls into the past between 23:59:00Z and
 * midnight and the propose chokes refuse it as already started. From noon
 * the rest of the day is always twelve hours, whatever the wall clock reads.
 */
export function utcNoonOf(now: Date = new Date()): Date {
  const date = new Date(now.getTime());
  date.setUTCHours(12, 0, 0, 0);
  return date;
}

/** RFC 5545 UTC stamp (`YYYYMMDDTHHMMSSZ`) of an instant, for ICS assertions. */
export function icsUtcStamp(date: Date): string {
  return date.toISOString().replace(/[-:]|\.\d{3}/g, "");
}
