import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import { candidacyStateSchema } from "./candidacy";
import { REPORT_EVENTS_MAX, reportGranularitySchema, reportWindowSchema } from "./candidate-report";

/**
 * The employer report contracts: the Zod mirror of `@matchwire/db`'s employer-report read model
 * (`marketSnapshotForJobs` / `flowForJobs` / `trendForJobs` / `eventsForJobs`).
 *
 * Vocabulary posture: the funnel stages are a CLOSED, ORDERED enum that deliberately STOPS at `offered` —
 * `accepted`/`converted` exist in the candidacy machine but belong to the room and list vocabulary, never report
 * stages; omitting them structurally prevents those states from surfacing as report stages. Windows,
 * granularities, and bucket derivation are the shared vocabulary (`candidate-report.ts`) — the employer report
 * re-exports nothing and re-invents nothing, so the same behavior keeps the same shape.
 */

// ---------------------------------------------------------------------------
// Funnel stages (closed, ordered, and ending at offered)
// ---------------------------------------------------------------------------

/**
 * Considered → outreach → reply → application or mutual interest → interview → offer, in canonical order.
 * `considered` counts the candidates matched with a job for the first time; the stages after it follow the
 * entry cohort, which it does not belong to.
 */
export const EMPLOYER_REPORT_FUNNEL_STAGES = [
  "considered",
  "interested",
  "replied",
  "applied",
  "interviewing",
  "offered",
] as const;
export const employerReportFunnelStageSchema = z
  .enum(EMPLOYER_REPORT_FUNNEL_STAGES)
  .describe("Employer report funnel stage, in canonical order — stops at offered.");

const countField = z.int().min(0).describe("Count (zero-filled).");

// ---------------------------------------------------------------------------
// Market snapshot — now (window-free by signature)
// ---------------------------------------------------------------------------

/**
 * Desired-salary band relative to THIS posting's disclosed annual range: `below` means the candidate's desired
 * minimum is below the offer's lower bound, `within` means it is inside the range, and `above` means it exceeds
 * the upper bound. Candidates without a stated desired salary sit in no band (honest omission).
 */
export const employerMarketBandsSchema = z
  .strictObject({
    below: countField,
    within: countField,
    above: countField,
  })
  .describe("Desired-salary band histogram relative to the posting's own offer range.");

export const employerMarketJobSchema = z.strictObject({
  jobId: z.uuid().describe("Job ID for this part of the report."),
  /** Candidates matching every condition that `candidateConditionsForPosting` (`@matchwire/db`) reads from the posting. */
  fit: countField,
  /** New arrivals in the last 7 days — THE one fixed short window, with the same WHERE as `fit`. */
  new7d: countField,
  /** `null` = the posting discloses no comparable annual range (undisclosed or hourly) — no invented boundaries. */
  bands: employerMarketBandsSchema.nullable(),
});

/**
 * The market snapshot — now, deliberately WINDOW-FREE because the read model takes no window parameter. `union`
 * is the OR-predicate unique count over the persons base table: one person per row means each person is counted
 * once by construction (research 20 §10-5). It is present only when 2+ jobs are requested.
 */
export const employerMarketSnapshotSchema = z
  .strictObject({
    jobs: z.array(employerMarketJobSchema),
    union: z
      .strictObject({
        fit: countField,
        new7d: countField,
      })
      .nullable(),
  })
  .describe("The market now: per-posting frame counts plus the multi-job union unique count.");
export type EmployerMarketSnapshot = z.infer<typeof employerMarketSnapshotSchema>;

// ---------------------------------------------------------------------------
// Flow — outcomes for the W-entry cohort
// ---------------------------------------------------------------------------

/**
 * One funnel stage row. `measurable: false` (`considered` before the first recorded match) carries `count: null`
 * and must be HIDDEN in the UI, never a lying 0. `rateFromPrevious` is computed HERE, not in the surface:
 * integer percent vs the previous stage; `null` when that stage is absent, zero or `considered` (which counts
 * another group), or when this stage EXCEEDS it (direct applications can bypass outreach, so a >100% rate
 * would be a lie).
 */
export const employerFlowStageSchema = z.strictObject({
  stage: employerReportFunnelStageSchema,
  measurable: z.boolean().describe("false = no match recorded yet; hide the stage, never show 0."),
  count: countField.nullable(),
  rateFromPrevious: z.int().min(0).max(100).nullable(),
});
export type EmployerFlowStage = z.infer<typeof employerFlowStageSchema>;

export const employerFlowJobSchema = z.strictObject({
  jobId: z.uuid().describe("Job ID for this part of the report."),
  /** (person, job) pairs whose FIRST event after `considered` is in the window. */
  cohortSize: countField,
  /** All stages present, in {@link EMPLOYER_REPORT_FUNNEL_STAGES} order. */
  stages: z.array(employerFlowStageSchema).length(EMPLOYER_REPORT_FUNNEL_STAGES.length),
});

/**
 * The W-entry cohort flow: pairs entering in `[windowStart, now]`, each stage counting the cohort pairs that
 * reached it BY TODAY (tracking does not stop at the window boundary). `total` is DERIVED as the per-job sum inside
 * the read model — pairs are (person, job)-keyed, so the sum IS the union (the mock totalFlow discipline; never
 * an independent aggregation).
 */
export const employerFlowSchema = z
  .strictObject({
    window: reportWindowSchema,
    windowStart: z.date(),
    generatedAt: z.date(),
    jobs: z.array(employerFlowJobSchema),
    total: z.strictObject({
      cohortSize: countField,
      stages: z.array(employerFlowStageSchema).length(EMPLOYER_REPORT_FUNNEL_STAGES.length),
    }),
  })
  .describe("Movement: where the window-entry cohort went — per job plus the derived total.");
export type EmployerFlow = z.infer<typeof employerFlowSchema>;

// ---------------------------------------------------------------------------
// Consideration trend
// ---------------------------------------------------------------------------

export const employerTrendPointSchema = z.strictObject({
  /** The bucket's START instant — also its label. */
  start: z.date(),
  count: countField,
});

/**
 * Consideration trend: candidates matched with the selected jobs for the first time, per bucket. Points begin
 * with the bucket of the first match, and a later empty bucket is a real 0. While no match is recorded the read
 * model returns `measurable: false` with ZERO points — never bars of lying zeros.
 */
export const employerTrendSchema = z
  .strictObject({
    granularity: reportGranularitySchema,
    measurable: z.boolean(),
    points: z.array(employerTrendPointSchema),
  })
  .describe(
    "Consideration trend — granularity derived from the window (m1=week, m3=fortnight, m6=month).",
  );
export type EmployerTrend = z.infer<typeof employerTrendSchema>;

// ---------------------------------------------------------------------------
// Events (capture/spine reads only; decided rows carry real names)
// ---------------------------------------------------------------------------

/**
 * The v1 event vocabulary excludes derived non-events such as "no response after 14 days"; those belong to the
 * bottleneck-detection read model. Accepted/converted transitions belong to the room and list vocabulary.
 * Neither is a report event.
 */
export const EMPLOYER_REPORT_EVENT_KINDS = [
  "published",
  "interested",
  "replied",
  "applied",
  "interview_confirmed",
  "transition",
] as const;
export const employerReportEventKindSchema = z
  .enum(EMPLOYER_REPORT_EVENT_KINDS)
  .describe("Dated employer report event kind (v1 closed vocabulary).");
export type EmployerReportEventKind = z.infer<typeof employerReportEventKindSchema>;

export const employerReportEventSchema = z.strictObject({
  kind: employerReportEventKindSchema,
  occurredAt: z.date(),
  jobId: z.uuid().describe("Job ID for this part of the report."),
  /**
   * The candidate's display name, resolved in-organization at read time —
   * `null` = erased person, which the surface renders without inventing a
   * name, or a kind with no candidate axis (`published`).
   */
  candidateName: writtenBy("candidate", z.string()).nullable(),
  /**
   * Decided by: the transition's `actor_token` resolved to a same-organization person name — `null` = erased
   * or unattributed.
   */
  deciderName: writtenBy("company", z.string()).nullable(),
  /** `transition` only: the entered state. */
  toState: candidacyStateSchema.nullable(),
  /** Bad news (declined/withdrawn) is displayed as `--error-text`. */
  bad: z.boolean(),
});
export type EmployerReportEvent = z.infer<typeof employerReportEventSchema>;

export const employerReportEventsSchema = z
  .strictObject({
    /** Newest first, capped at the shared `REPORT_EVENTS_MAX`. */
    items: z.array(employerReportEventSchema).max(REPORT_EVENTS_MAX),
    /** The uncapped in-window total used by the "N more" affordance. */
    totalCount: countField,
  })
  .describe("Dated events: the in-window merged timeline across the selected jobs.");
export type EmployerReportEvents = z.infer<typeof employerReportEventsSchema>;

// ---------------------------------------------------------------------------
// MCP-boundary output mirrors — ISO datetimes, additive
// ---------------------------------------------------------------------------

/**
 * ISO-string mirrors of the `z.date()`-carrying report shapes for the MCP boundary: `Date` → qualified ISO strings
 * at the tool surface, the `conversation-inbox.ts` posture. Only the date fields differ — every other field reuses the
 * db-side schemas above verbatim, so there is one vocabulary owner. `employerMarketSnapshotSchema` carries no
 * date, so the market tool reuses it as-is (no `*Output` twin). Drift protection is the consumer-side compile
 * pin: `@matchwire/mcp`'s converters take the db type in and return the Output type, making drift a compile-time
 * error.
 */

export const employerTrendPointOutputSchema = z.strictObject({
  /** The bucket's START instant (ISO 8601, UTC) — also its label. */
  start: isoDatetimeSchema(),
  count: countField,
});

/** {@link employerFlowSchema} with ISO datetimes — the MCP boundary mirror. */
export const employerFlowOutputSchema = z
  .strictObject({
    window: reportWindowSchema,
    /** The window's lower bound (ISO 8601, UTC) — derived from window × timeZone. */
    windowStart: isoDatetimeSchema(),
    /** When the report was computed (ISO 8601, UTC) — the window's upper bound. */
    generatedAt: isoDatetimeSchema(),
    jobs: z.array(employerFlowJobSchema),
    total: z.strictObject({
      cohortSize: countField,
      stages: z.array(employerFlowStageSchema).length(EMPLOYER_REPORT_FUNNEL_STAGES.length),
    }),
  })
  .describe(
    "Movement: where the window-entry cohort went — per job plus the derived total (ISO datetimes).",
  );
export type EmployerFlowOutput = z.infer<typeof employerFlowOutputSchema>;

/** {@link employerTrendSchema} with ISO datetimes — the MCP boundary mirror. */
export const employerTrendOutputSchema = z
  .strictObject({
    granularity: reportGranularitySchema,
    measurable: z.boolean(),
    points: z.array(employerTrendPointOutputSchema),
  })
  .describe(
    "Consideration trend: candidates matched for the first time, per bucket. measurable false = no " +
      "match recorded yet (zero points).",
  );
export type EmployerTrendOutput = z.infer<typeof employerTrendOutputSchema>;

/** {@link employerReportEventSchema} with ISO datetimes — the MCP boundary mirror. */
export const employerReportEventOutputSchema = z.strictObject({
  kind: employerReportEventKindSchema,
  occurredAt: isoDatetimeSchema(),
  jobId: z.uuid().describe("Job ID for this part of the report."),
  /** Read-time in-organization display name — `null` = erased person or a kind with no candidate axis. */
  candidateName: writtenBy("candidate", z.string()).nullable(),
  /** Decided by: resolved to a same-organization person name — `null` = erased or unattributed. */
  deciderName: writtenBy("company", z.string()).nullable(),
  /** `transition` only: the entered state. */
  toState: candidacyStateSchema.nullable(),
  /** Bad news (declined/withdrawn). */
  bad: z.boolean(),
});

/** {@link employerReportEventsSchema} with ISO datetimes — the MCP boundary mirror. */
export const employerReportEventsOutputSchema = z
  .strictObject({
    /** Newest first, capped at the shared `REPORT_EVENTS_MAX`. */
    items: z.array(employerReportEventOutputSchema).max(REPORT_EVENTS_MAX),
    /** The uncapped in-window total used by the "N more" affordance. */
    totalCount: countField,
  })
  .describe(
    "Dated events: the in-window merged timeline across the selected jobs (ISO datetimes).",
  );
export type EmployerReportEventsOutput = z.infer<typeof employerReportEventsOutputSchema>;

// ---------------------------------------------------------------------------
// One case from this period — the employer counterpart to the candidate report's anecdote
// ---------------------------------------------------------------------------

/**
 * One case from this period: ONE W-entry cohort pair, excerpted as dated facts — the mirror of `candidate-report.ts`'s
 * `reportHighlightSchema` with the employer-side name posture: `candidateName` resolves in-organization at read time,
 * `null` = erased (the surface renders the honest nameless sentence). Never a narrative store — entries are the
 * SAME stage events the flow counted, so the numbers and narrative share a source. The `outcome` excerpt carries
 * an unfavorable terminal event without widening the closed stage vocabulary.
 */
export const employerReportHighlightSchema = z.strictObject({
  jobId: z.uuid().describe("Job ID for this part of the report."),
  /** Read-time in-organization display name — `null` = erased person. */
  candidateName: writtenBy("candidate", z.string()).nullable(),
  /** The pair's first reach per stage, oldest first. */
  entries: z.array(
    z.strictObject({
      stage: employerReportFunnelStageSchema,
      occurredAt: z.date(),
    }),
  ),
  /**
   * The pair's declined/withdrawn terminal, when one exists (an unfavorable fact excerpt, never a
   * stage).
   */
  outcome: z
    .strictObject({
      toState: z.enum(["declined", "withdrawn"]),
      occurredAt: z.date(),
    })
    .nullable(),
});
export type EmployerReportHighlight = z.infer<typeof employerReportHighlightSchema>;
