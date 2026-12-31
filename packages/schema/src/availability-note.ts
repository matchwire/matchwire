import { z } from "zod";
import {
  AVAILABILITY_DATE_PATTERN,
  AVAILABILITY_TIME_PATTERN,
  MAX_OCCURRENCES,
  MAX_UNTIL_DAYS,
  weekdayDatesInWindow,
} from "./availability-repeat";
import {
  addCalendarDays,
  isCalendarDate,
  zonedCalendarDate,
  availabilityInterval,
} from "./zoned-time";

/**
 * The reading of a candidate's written time bands (product canon §2
 * matchwire, §3 7–8; D-139): what the save-time conversion's LLM seam
 * answers, and the ONLY shape it may answer. Two kinds of band and nothing
 * else — a weekday set × a wall-clock band, or one calendar date × a band.
 * Words that name no band (a negation alone, a relative week, "any time",
 * an instruction) read as `readable: false` with no bands: the words still
 * reach the company as words; nothing is registered (§4 — not a judgement,
 * and no guessed value). The daytime edges the prompt promises (09:00–22:00)
 * are the prompt's; this contract only holds the structure.
 */

/** How many bands one note may unfold into — a note is one short line. */
export const AVAILABILITY_NOTE_MAX_BANDS = 10;

/** `HH:MM` — five characters by the pattern; the bound is ADR-0153's. */
const timeSchema = z.string().max(5).regex(AVAILABILITY_TIME_PATTERN);

const bandShape = {
  start: timeSchema.describe("Wall-clock start (HH:MM) in the candidate's time zone."),
  end: timeSchema.describe("Wall-clock end (HH:MM, 24:00 allowed) — after start."),
};

export const availabilityNoteBandSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("weekly"),
      weekdays: z
        .array(z.number().int().min(0).max(6))
        .min(1)
        .max(7)
        .describe("JS weekdays (0 = Sunday … 6 = Saturday) the band recurs on."),
      ...bandShape,
    }),
    z.strictObject({
      kind: z.literal("date"),
      date: z
        .string()
        .max(10)
        .regex(AVAILABILITY_DATE_PATTERN)
        .refine(isCalendarDate, { message: "not a calendar date" })
        .describe("One calendar date (YYYY-MM-DD) the band applies to."),
      ...bandShape,
    }),
  ])
  .refine((band) => band.start < band.end, { message: "end must be after start", path: ["end"] });
export type AvailabilityNoteBand = z.infer<typeof availabilityNoteBandSchema>;

export const availabilityNoteReadSchema = z
  .strictObject({
    readable: z
      .boolean()
      .describe("Whether the words name at least one concrete band; false = register nothing."),
    bands: z.array(availabilityNoteBandSchema).max(AVAILABILITY_NOTE_MAX_BANDS),
  })
  .refine((read) => read.readable === read.bands.length > 0, {
    message: "readable iff at least one band",
    path: ["readable"],
  })
  .describe(
    "The structured reading of a candidate's written time bands, or an honest 'unreadable'.",
  );
export type AvailabilityNoteRead = z.infer<typeof availabilityNoteReadSchema>;

function isDateInWindow(date: string, from: string, until: string) {
  return date >= from && date <= until;
}

/**
 * Unfold the bands into real intervals — the SAME window and the same
 * calendar walk as the grid's weekly repeat (`weekdayDatesInWindow`, 84
 * days), from the boundary's calendar day in `timeZone`. A `date` band
 * outside the window is dropped; an interval ending at or before the
 * boundary is dropped and one straddling it is cut to start there (the past
 * is never registered). Overlapping bands of one day are unioned, and the
 * earliest {@link MAX_OCCURRENCES} intervals survive — the choke's batch cap.
 */
export function expandAvailabilityNoteBands(input: {
  bands: readonly AvailabilityNoteBand[];
  timeZone: string;
  boundary: Date;
}): { startsAt: Date; endsAt: Date }[] {
  const from = zonedCalendarDate(input.boundary, input.timeZone);
  const until = addCalendarDays(from, MAX_UNTIL_DAYS);
  const raw: { startsAt: number; endsAt: number }[] = [];
  for (const band of input.bands) {
    const dates =
      band.kind === "weekly"
        ? weekdayDatesInWindow(from, until, band.weekdays)
        : isDateInWindow(band.date, from, until)
          ? [band.date]
          : [];
    for (const date of dates) {
      const interval = availabilityInterval(date, band.start, band.end, input.timeZone);
      if (interval === null) continue;
      const startsAt = Math.max(interval.startsAt.getTime(), input.boundary.getTime());
      const endsAt = interval.endsAt.getTime();
      if (endsAt > startsAt) raw.push({ startsAt, endsAt });
    }
  }
  raw.sort((a, b) => a.startsAt - b.startsAt || a.endsAt - b.endsAt);
  const union: { startsAt: number; endsAt: number }[] = [];
  for (const interval of raw) {
    const last = union[union.length - 1];
    if (last !== undefined && interval.startsAt <= last.endsAt) {
      last.endsAt = Math.max(last.endsAt, interval.endsAt);
    } else {
      union.push({ ...interval });
    }
  }
  return union.slice(0, MAX_OCCURRENCES).map((interval) => ({
    startsAt: new Date(interval.startsAt),
    endsAt: new Date(interval.endsAt),
  }));
}
