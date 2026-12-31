import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The one clock the VRT world reads, and the anchors derived from it.
 *
 * Kept apart from `vrt-seed.ts` so the anchors can be exercised without a
 * database: importing the seeder pulls in `@matchwire/db` and the e2e
 * connection helpers, which the `helpers/*.test.ts` lane has neither.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;

// Keep this offset aligned with the browser's Asia/Tokyo time zone. A mismatch moves the
// date boundary and makes snapshots depend on the run hour.
const VRT_TZ_OFFSET = 9 * HOUR;

/** Replays a run at another instant: moves the seed anchors and the shot clock together. */
const VRT_NOW_ENV = "MW_VRT_NOW";

/**
 * The override instant, or `null` when unset. An unparseable value throws
 * rather than falling back to the real clock: a silent fallback would report a
 * cross-offset run as byte-identical for the one reason that proves nothing.
 */
function vrtNowOverride(env: NodeJS.ProcessEnv = process.env): Date | null {
  const raw = env[VRT_NOW_ENV];
  if (raw === undefined || raw.trim() === "") return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${VRT_NOW_ENV} is not an ISO-8601 instant: ${JSON.stringify(raw)}`);
  }
  return parsed;
}

let memoizedNow: Date | null = null;

/**
 * Read once per setup attempt so every seed chapter agrees. Admission compares
 * this day with the later capture day; a crossing needs a fresh world.
 */
function vrtNow(): Date {
  memoizedNow ??= vrtNowOverride() ?? new Date();
  return memoizedNow;
}

/** The calendar year `instant` falls in, read in the browser's fixed +9h zone. */
export function vrtZonedYear(instant: Date): number {
  return new Date(instant.getTime() + VRT_TZ_OFFSET).getUTCFullYear();
}

/**
 * Subtract whole days from Tokyo midnight so relative dates stay on the same side of the
 * day boundary throughout a run.
 */
export function vrtDayAnchor(): Date {
  return vrtDayHead(vrtNow());
}

/** JST midnight of the day `instant` falls in — `vrtDayAnchor()` for any instant. */
export function vrtDayHead(instant: Date): Date {
  return new Date(Math.floor((instant.getTime() + VRT_TZ_OFFSET) / DAY) * DAY - VRT_TZ_OFFSET);
}

/** One interval of the candidate slot scene. */
export interface VrtInterval {
  readonly startsAt: Date;
  readonly endsAt: Date;
}

/**
 * The candidate chapter's slot scene: two proposed interviews and the two
 * availability windows that contain them, 11 and 12 days after the run day at
 * fixed JST times (12:00–13:00 and 12:30–13:30 inside 12:00–13:00 and
 * 12:00–14:00).
 *
 * The dates follow the run day because a fixed FUTURE date always arrives:
 * the week grid starts drawing it the Monday before, the slot card stops
 * offering it at its start, and `proposeInterviewSlot` refuses to write it
 * afterwards — the whole lane then dies while seeding. Eleven days is past
 * every horizon that reads the run day: the proposal is writable whenever the
 * seed runs (its start is at least ten and a half days after any instant of
 * the run day), and the earliest it can sit is four days beyond the week
 * grid's first window, whose Monday is at most six days behind the run day.
 *
 * What moves instead is the printed date, every day, and its glyph count at a
 * month, a two-digit day and the year's end. Each face that prints it is on
 * the clock registry, masked, and its box reserved in vrt-clock-css.ts.
 */
export function vrtCandidateSlotScene(anchor: Date = vrtDayAnchor()): {
  readonly proposals: readonly [VrtInterval, VrtInterval];
  readonly availability: readonly [VrtInterval, VrtInterval];
} {
  const at = (days: number, hours: number) =>
    new Date(anchor.getTime() + days * DAY + hours * HOUR);
  return {
    proposals: [
      { startsAt: at(11, 12), endsAt: at(11, 13) },
      { startsAt: at(12, 12.5), endsAt: at(12, 13.5) },
    ],
    availability: [
      { startsAt: at(11, 12), endsAt: at(11, 13) },
      { startsAt: at(12, 12), endsAt: at(12, 14) },
    ],
  };
}

/** `MM-DDTHH:mm:ss+09:00` — the tail of a JST instant, its year left to the clock. */
const MONTH_DAY_TIME_RE =
  /^(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\+09:00$/;

/**
 * A fixed JST month/day/time in the clock's own calendar year.
 *
 * Absolute month/day renders compare their instant's year against the
 * viewer's `now` and print the year only when the two differ, so a seed
 * literal carrying a hard year repaints those shots the first time the
 * suite runs in the NEXT one. Anchoring the year to the clock keeps that
 * comparison true by construction while the printed month/day stays put —
 * which `vrtDayAnchor()` cannot do, being a moving day.
 *
 * The offset is required to be `+09:00` so the month/day written here is the
 * one the shot prints; any other offset can land on the neighbouring day.
 */
export function vrtClockYearInstant(monthDayTime: string, now: Date = vrtNow()): Date {
  assert.match(
    monthDayTime,
    MONTH_DAY_TIME_RE,
    `VRT year anchor must be written as MM-DDTHH:mm:ss+09:00, got ${JSON.stringify(monthDayTime)}`,
  );
  const year = vrtZonedYear(now);
  const instant = new Date(`${year}-${monthDayTime}`);
  // Read the day back out rather than checking for NaN: a day that does not
  // exist in this year rolls FORWARD (Feb 29 of a common year parses as March
  // 1), so a Feb 29 anchor would print 2/29 in leap years and 3/1 in the
  // rest — the calendar-driven repaint this whole module exists to remove.
  const readBack = Number.isNaN(instant.getTime())
    ? "unparseable"
    : `${new Date(instant.getTime() + VRT_TZ_OFFSET).toISOString().slice(5, 19)}+09:00`;
  assert.equal(
    readBack,
    monthDayTime,
    `VRT year anchor ${JSON.stringify(monthDayTime)} does not exist in ${year}`,
  );
  return instant;
}

/**
 * The frozen browser-clock instant for page shots: global-setup
 * writes it AFTER all seeding and session walks (so it is ≥ every seed-time
 * `now()` write — an earlier instant would flip the staff chapter's
 * `floor(elapsed / day)` renders to k−1), and pages.vrt.spec.ts feeds it to
 * `page.clock.setFixedTime` before navigation. Client-side date derivations
 * then depend only on the seed, never on the shot's wall clock (a run
 * straddling JST midnight included).
 */
const VRT_CLOCK_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-clock.json",
);

/** Discard both writer and reader state, including an earlier run's file. */
export async function resetVrtClock(): Promise<void> {
  memoizedNow = null;
  vrtClock = null;
  const { rm } = await import("node:fs/promises");
  await rm(VRT_CLOCK_STATE, { force: true });
}

export async function beginVrtClock(): Promise<void> {
  await resetVrtClock();
  vrtNow();
}

export class VrtDateCrossing extends Error {}

function zonedDate(instant: Date): string {
  return new Date(instant.getTime() + VRT_TZ_OFFSET).toISOString().slice(0, 10);
}

export async function captureVrtClock(): Promise<void> {
  const { writeFile, mkdir } = await import("node:fs/promises");
  // Without an override this reads the clock HERE rather than reusing the
  // memoized seed instant, because the ≥-every-write ordering above is the
  // whole reason this call sits at the end of setup. With one, both sides are
  // the override and the assert below has nothing left to compare.
  const fixedAt = vrtNowOverride() ?? new Date();
  const seedAt = vrtNow();
  assert.ok(fixedAt >= seedAt, "VRT capture clock moved backwards during setup");
  if (zonedDate(fixedAt) !== zonedDate(seedAt)) {
    throw new VrtDateCrossing(
      `VRT setup crossed the JST date: seed=${zonedDate(seedAt)}, capture=${zonedDate(fixedAt)}`,
    );
  }
  await mkdir(path.dirname(VRT_CLOCK_STATE), { recursive: true });
  await writeFile(VRT_CLOCK_STATE, JSON.stringify({ fixedAt: fixedAt.toISOString() }));
}

// Memoized per worker process: global-setup writes the file once and it never
// changes mid-run, so one read serves every openPinned call, and a missing
// file surfaces as one descriptive failure instead of a bare ENOENT per test.
let vrtClock: Promise<Date> | null = null;

export function readVrtClock(): Promise<Date> {
  vrtClock ??= (async () => {
    const { readFile } = await import("node:fs/promises");
    try {
      const parsed = JSON.parse(await readFile(VRT_CLOCK_STATE, "utf8")) as { fixedAt: string };
      return new Date(parsed.fixedAt);
    } catch (error) {
      throw new Error(
        `VRT clock state is unreadable at ${VRT_CLOCK_STATE} — did global-setup.vrt.ts run?`,
        { cause: error },
      );
    }
  })();
  return vrtClock;
}
