import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { candidacyStateSchema } from "./candidacy";
import { zonedCalendarDate, zonedDateTimeToUtc } from "./zoned-time";

/**
 * The candidate report contracts: the Zod mirror of
 * `@matchwire/db`'s `getCandidateReport` read model plus the PURE
 * window→bucket derivation every report consumer shares.
 *
 * Vocabulary posture: every enum here is closed and additive-only — the
 * funnel stages have a display order; rate math uses explicit containment edges. The
 * agent-activity kinds are the `agent_activity_events.kind` axis, and every
 * writer must use exactly these values; the window keys are the
 * report page's single period selector.
 */

/**
 * The agent's pre-funnel activity kinds: `considered` (entered consideration) and `frame_matched` (conditions
 * matched).
 * Both are written through the `recordAgentActivityEventsIfNew` choke point; the vocabulary is shared so the
 * capture table and the report funnel cannot drift.
 */
export const AGENT_ACTIVITY_KINDS = ["considered", "frame_matched"] as const;
export const agentActivityKindSchema = z
  .enum(AGENT_ACTIVITY_KINDS)
  .describe(
    'Agent activity kind: "considered" (entered consideration) or "frame_matched" (conditions matched).',
  );
export type AgentActivityKind = z.infer<typeof agentActivityKindSchema>;

/**
 * The report funnel's canonical stage order: the two agent-activity stages, then mutual (mutual interest),
 * applied (application), and interview_confirmed (interview confirmed). This is
 * a display order, not a claim that every adjacent pair is a containment edge:
 * direct applications, for example, need not pass through mutual interest.
 */
export const REPORT_FUNNEL_STAGES = [
  "considered",
  "frame_matched",
  "mutual",
  "applied",
  "interview_confirmed",
] as const;
export const reportFunnelStageSchema = z
  .enum(REPORT_FUNNEL_STAGES)
  .describe("Report funnel stage, in canonical order.");
export type ReportFunnelStage = (typeof REPORT_FUNNEL_STAGES)[number];

/** The single period selector's window keys (last 1/3/6 months). */
export const REPORT_WINDOWS = ["m1", "m3", "m6"] as const;
export const reportWindowSchema = z
  .enum(REPORT_WINDOWS)
  .describe('Report window: "m1" (last 1 month, default), "m3", or "m6".');
export type ReportWindow = z.infer<typeof reportWindowSchema>;

/** The window's DERIVED trend granularity — never independently selectable. */
export const REPORT_GRANULARITIES = ["week", "fortnight", "month"] as const;
export const reportGranularitySchema = z
  .enum(REPORT_GRANULARITIES)
  .describe("Trend bucket granularity, derived from the window (m1=week, m3=fortnight, m6=month).");
export type ReportGranularity = z.infer<typeof reportGranularitySchema>;

const DAYS_FROM_MONTH_START_TO_DAY_28 = 27;
const WINDOW_MONTHS: Record<ReportWindow, number> = { m1: 1, m3: 3, m6: 6 };
const GRANULARITY_BY_WINDOW: Record<ReportWindow, ReportGranularity> = {
  m1: "week",
  m3: "fortnight",
  m6: "month",
};

/** One trend bucket: `[start, end)` UTC instants; the last bucket ends at `now` (partial). */
export interface ReportBucket {
  start: Date;
  end: Date;
}

export interface ReportBuckets {
  /** The window's lower bound — the first bucket's start. */
  windowStart: Date;
  granularity: ReportGranularity;
  /** Four to seven buckets, labeled by their START date. */
  buckets: ReportBucket[];
}

export interface DeriveReportBucketsInput {
  window: ReportWindow;
  /** The window's upper bound (today's instant). */
  now: Date;
  /** IANA zone for calendar boundaries (week = Monday 00:00, month = first day 00:00). */
  timeZone: string;
}

/** Calendar-date triple (no instant semantics until zoned to midnight). */
interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

/**
 * The UTC instant of `date`'s 00:00 wall clock in `timeZone` — the two-pass
 * offset probe (a DST transition can shift the first guess by the old
 * offset; the second pass converges).
 */
function zonedMidnightUtc(date: CalendarDate, timeZone: string): Date {
  const day = [date.year, date.month, date.day]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
  return zonedDateTimeToUtc(day, "00:00", timeZone);
}

/** `date` minus `months` calendar months, day-of-month clamped to the target month's length. */
function minusMonthsClamped(date: CalendarDate, months: number): CalendarDate {
  const zeroBased = date.year * 12 + (date.month - 1) - months;
  const year = Math.floor(zeroBased / 12);
  const month = (((zeroBased % 12) + 12) % 12) + 1;
  // Day 0 of the NEXT month = the target month's last day.
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { year, month, day: Math.min(date.day, lastDay) };
}

/** Pure calendar-date day arithmetic (a calendar date's weekday is zone-independent). */
function addDays(date: CalendarDate, days: number): CalendarDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/** The first Monday ON or AFTER `date`, matching the mock's `isoNextMonday` origin. */
function nextMondayOnOrAfter(date: CalendarDate): CalendarDate {
  const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  // getUTCDay: Sunday=0 … Saturday=6; Monday=1.
  return addDays(date, (8 - weekday) % 7);
}

/** The first month-start (day 1) ON or AFTER `date`. */
function nextMonthStartOnOrAfter(date: CalendarDate): CalendarDate {
  if (date.day === 1) return date;
  const next =
    date.month === 12
      ? { year: date.year + 1, month: 1 }
      : { year: date.year, month: date.month + 1 };
  return { ...next, day: 1 };
}

/**
 * The report's window→bucket derivation — ONE pure function every consumer shares, so every reading cuts on
 * the SAME `[windowStart, now]` (the candidate report reads `windowStart` only; the employer report reads the
 * buckets too):
 *
 * - Every window is a rolling window ending TODAY.
 * - `windowStart` = the head of the first COMPLETE bucket on/after `now − N months` (m1/m3: the next Monday 00:00; m6: the next month-start 00:00) — a partial leading bucket is structurally impossible.
 * - Granularity is DERIVED: m1=week (4–5 points), m3=fortnight (6–7), m6=month (6–7: on a month-start day past 00:00 the origin IS a complete month head, so 6 complete months plus today's partial) — always 4–7 points.
 * - Bucket labels are their START date; the last bucket ends at `now` (partial, "through today").
 */
export function deriveReportBuckets(input: DeriveReportBucketsInput): ReportBuckets {
  const { window, now, timeZone } = input;
  const months = WINDOW_MONTHS[window];
  const granularity = GRANULARITY_BY_WINDOW[window];
  const [year = 0, month = 1, day = 1] = zonedCalendarDate(now, timeZone).split("-").map(Number);
  const origin = minusMonthsClamped({ year, month, day }, months);
  const startDate =
    granularity === "month" ? nextMonthStartOnOrAfter(origin) : nextMondayOnOrAfter(origin);
  const windowStart = zonedMidnightUtc(startDate, timeZone);

  const buckets: ReportBucket[] = [];
  let cursor = startDate;
  let cursorInstant = windowStart;
  while (cursorInstant.getTime() < now.getTime()) {
    const nextDate =
      granularity === "month"
        ? nextMonthStartOnOrAfter(addDays(cursor, DAYS_FROM_MONTH_START_TO_DAY_28))
        : addDays(cursor, granularity === "week" ? 7 : 14);
    const nextInstant = zonedMidnightUtc(nextDate, timeZone);
    buckets.push({
      start: cursorInstant,
      end: nextInstant.getTime() < now.getTime() ? nextInstant : now,
    });
    cursor = nextDate;
    cursorInstant = nextInstant;
  }
  return { windowStart, granularity, buckets };
}

// ---------------------------------------------------------------------------
// Report output mirror
// ---------------------------------------------------------------------------

const reportCountField = z.int().min(0).describe("Event count (zero-filled).");

/** The dated-events list cap; the UI summarizes the remainder as "N more". */
export const REPORT_EVENTS_MAX = 20;

export const REPORT_EVENT_KINDS = [
  "candidacy_transition",
  "mutual",
  "interview_confirmed",
] as const;
export const reportEventKindSchema = z
  .enum(REPORT_EVENT_KINDS)
  .describe("Dated report event kind.");

export const reportEventSchema = z.strictObject({
  kind: reportEventKindSchema,
  occurredAt: z.date(),
  jobId: z.uuid().describe("ID of the job in this report."),
  /** The application-detail link target, when the event rides a candidacy. */
  candidacyId: z.uuid().nullable().describe("Selection ID for this activity, null if none."),
  /** `candidacy_transition` only: the entered state. */
  toState: candidacyStateSchema.nullable(),
});
export type ReportEvent = z.infer<typeof reportEventSchema>;

export const reportEventsSchema = z.strictObject({
  /** Newest first, capped at {@link REPORT_EVENTS_MAX}. */
  items: z.array(reportEventSchema).max(REPORT_EVENTS_MAX),
  /** The uncapped in-window total. */
  totalCount: reportCountField,
});

/**
 * One highlight from this period: the cohort pair that advanced FURTHEST — an excerpt of the SAME data (its in-window stage
 * entries), never a dedicated store.
 */
export const reportHighlightSchema = z.strictObject({
  jobId: z.uuid().describe("Job ID for this highlight."),
  /** The application-detail link target, when the pair has a candidacy. */
  candidacyId: z.uuid().nullable().describe("Selection ID for this activity, null if none."),
  /** The furthest stage the pair reached by today. */
  stage: reportFunnelStageSchema,
  /** The pair's in-window stage entries, oldest first (first entry per stage). */
  entries: z.array(
    z.strictObject({
      stage: reportFunnelStageSchema,
      occurredAt: z.date(),
    }),
  ),
});

/**
 * The report's three display states: `paused` (derived openToWork currently false), `quiet` (openToWork true, no
 * in-window flow and no in-window events — the mock's day1 folds in here), else `normal`.
 */
export const REPORT_STATUSES = ["normal", "quiet", "paused"] as const;
export const reportStatusSchema = z.enum(REPORT_STATUSES);
export type ReportStatus = z.infer<typeof reportStatusSchema>;

/**
 * In-progress breakdown for the quiet state: how many pairs are still ongoing. Every ongoing pair waits on the
 * counterpart — the person has no pending seat of their own once nothing moves (`docs/product-canon.md` §5).
 */
export const quietBreakdownSchema = z.strictObject({
  /** Ongoing candidacies (ACTIVE_CANDIDACY_STATES) for the person. */
  active: reportCountField,
});

export const candidateReportSchema = z
  .strictObject({
    window: reportWindowSchema,
    /** The shared lower bound every section cuts on. */
    windowStart: z.date(),
    /** The shared upper bound (`now` at read time). */
    generatedAt: z.date(),
    events: reportEventsSchema,
    highlight: reportHighlightSchema.nullable(),
    status: reportStatusSchema,
    /** In-progress breakdown for the quiet state (`status: "quiet"` only — null otherwise). */
    quietBreakdown: quietBreakdownSchema.nullable(),
  })
  .describe("The candidate report read model — one window, every section on the same cut.");
export type CandidateReport = z.infer<typeof candidateReportSchema>;

/**
 * ISO-string mirrors of the `z.date()`-carrying report shapes for the MCP boundary: `Date` → qualified ISO strings
 * at the tool surface, the `employer-report.ts` posture. Only the date fields differ — every other field reuses
 * the db-side schemas above verbatim (`quietBreakdownSchema`, every enum), so there is one vocabulary owner.
 * The wire carries the read model's seven keys, the same set at every nesting level — the ISO datetimes are
 * the only difference. Drift protection is the consumer-side compile pin: `@matchwire/mcp`'s converter takes the db
 * type in and returns the Output type, making a field move a compile-time error.
 */

/** {@link reportEventSchema} with an ISO datetime — the MCP boundary mirror. */
export const reportEventOutputSchema = z.strictObject({
  kind: reportEventKindSchema,
  occurredAt: isoDatetimeSchema().describe("When the event happened (ISO 8601, UTC)."),
  jobId: z.uuid().describe("ID of the job in this report."),
  /** The application-detail link target, when the event rides a candidacy. */
  candidacyId: z.uuid().nullable().describe("Selection ID for this activity, null if none."),
  /** `candidacy_transition` only: the entered state. */
  toState: candidacyStateSchema.nullable(),
});

/** {@link reportEventsSchema} with ISO datetimes — the MCP boundary mirror. */
export const reportEventsOutputSchema = z.strictObject({
  /** Newest first, capped at {@link REPORT_EVENTS_MAX}. */
  items: z.array(reportEventOutputSchema).max(REPORT_EVENTS_MAX),
  /** The uncapped in-window total. */
  totalCount: reportCountField,
});

/** {@link reportHighlightSchema} with ISO datetimes — the MCP boundary mirror. */
export const reportHighlightOutputSchema = z.strictObject({
  jobId: z.uuid().describe("Job ID for this highlight."),
  /** The application-detail link target, when the pair has a candidacy. */
  candidacyId: z.uuid().nullable().describe("Selection ID for this activity, null if none."),
  /** The furthest stage the pair reached by today. */
  stage: reportFunnelStageSchema,
  /** The pair's in-window stage entries, oldest first (first entry per stage). */
  entries: z.array(
    z.strictObject({
      stage: reportFunnelStageSchema,
      occurredAt: isoDatetimeSchema(),
    }),
  ),
});

/** {@link candidateReportSchema} on the wire: the same keys, ISO datetimes. */
export const candidateReportOutputSchema = z
  .strictObject({
    window: reportWindowSchema,
    /** The shared lower bound every section cuts on (ISO 8601, UTC). */
    windowStart: isoDatetimeSchema(),
    /** The shared upper bound — when the report was computed (ISO 8601, UTC). */
    generatedAt: isoDatetimeSchema(),
    events: reportEventsOutputSchema,
    highlight: reportHighlightOutputSchema.nullable(),
    status: reportStatusSchema,
    /** In-progress breakdown for the quiet state (`status: "quiet"` only — null otherwise; no dates). */
    quietBreakdown: quietBreakdownSchema.nullable(),
  })
  .describe(
    "The candidate report on the wire — one window, every section on the same cut (ISO datetimes).",
  );
export type CandidateReportOutput = z.infer<typeof candidateReportOutputSchema>;
