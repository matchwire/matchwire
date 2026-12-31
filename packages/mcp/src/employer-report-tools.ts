import {
  eventsForJobs,
  flowForJobs,
  JOB_POSTING_KEYED_FETCH_MAX_IDS,
  marketSnapshotForJobs,
  trendForJobs,
} from "@matchwire/db";
import {
  type EmployerFlow,
  type EmployerFlowOutput,
  type EmployerMarketSnapshot,
  employerFlowOutputSchema,
  employerMarketSnapshotSchema,
  type EmployerReportEvents,
  type EmployerReportEventsOutput,
  employerReportEventsOutputSchema,
  type EmployerTrend,
  type EmployerTrendOutput,
  employerTrendOutputSchema,
  REPORT_EVENTS_MAX,
  reportWindowSchema,
  timeZoneSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { staffJobViewer } from "./job-posting-tools";
import { defineTool, NO_SUBJECT } from "./tool";

/**
 * Employer report MCP tools expose the `/report` read model to agents through four read-only, verbatim
 * pass-throughs of the same `@matchwire/db` reads the web loader calls (`marketSnapshotForJobs` / `flowForJobs`
 * / `trendForJobs` / `eventsForJobs`), one read model = one tool (the `analytics-tools.ts` canon), so agents
 * and humans always see identical numbers.
 *
 * - **Selection semantics are the read model's, never the loader's**: unknown, cross-organization, and unpublished IDs
 *   are silently dropped (fail-closed, the `getJobPostingsByIds` posture — no existence oracle); there is NO
 *   empty-selection→all-postings coercion here. That coercion is the web loader's URL-state rescue — silently
 *   answering with an all-postings aggregate would invite misreading by an agent.
 * - **Window defaults mirror the web**: `window` omitted = `m1`, `timeZone` omitted = `"UTC"` (the loader's
 *   `?? "UTC"`). The market read takes NO window input at all — "now" is structurally period-free (the
 *   read-model signature has no window parameter, and neither does this tool's input). `now` injection stays
 *   server-side (never a tool input).
 * - **Reads write nothing**: no impressions (an aggregate is not ranked exposure — ADR-0072), no notifications.
 * - The report contains aggregates. The tools cannot read the decision queue or grant permissions.
 */

/** The shared jobIds input — the mirror of the read model's own `jobIdsInputSchema`. */
const jobIdsInput = z
  .array(z.uuid())
  .min(1)
  .max(JOB_POSTING_KEYED_FETCH_MAX_IDS)
  .refine((ids) => new Set(ids).size === ids.length, { message: "jobIds must be unique" })
  .describe(
    `Use 1 to ${JOB_POSTING_KEYED_FETCH_MAX_IDS} distinct job IDs from list_job_postings postings[].jobId. ` +
      "Include every published job to count. Unpublished, unknown and other companies' jobs are skipped.",
  );

/** The shared window input — omitted = `m1`, the same default the /report page opens on. */
const windowInput = reportWindowSchema
  .optional()
  .describe("Report window (m1 / m3 / m6); omitted = m1 — the same default the web report uses.");

/** The shared timeZone input — omitted = UTC, the loader's `?? "UTC"` mirrored. */
const timeZoneInput = timeZoneSchema
  .optional()
  .describe(
    'IANA time zone the window boundary is interpreted in; omitted = "UTC". When you need ' +
      "the same numbers a human sees on their report, pass that viewer's time zone.",
  );

const SAME_NUMBERS_SENTENCE =
  "These numbers match the /report page. Reading them records no impressions and sends no notifications.";

/** Verbatim ISO mirror of the flow (compile pin: db type in, schema type out). */
function toEmployerFlowOutput(flow: EmployerFlow): EmployerFlowOutput {
  return {
    window: flow.window,
    windowStart: flow.windowStart.toISOString(),
    generatedAt: flow.generatedAt.toISOString(),
    // The per-job and total stage rows carry no Date — reused verbatim.
    jobs: flow.jobs,
    total: flow.total,
  };
}

/** Verbatim ISO mirror of the trend (compile pin). */
function toEmployerTrendOutput(trend: EmployerTrend): EmployerTrendOutput {
  return {
    granularity: trend.granularity,
    measurable: trend.measurable,
    points: trend.points.map((point) => ({
      start: point.start.toISOString(),
      count: point.count,
    })),
  };
}

/** Verbatim ISO mirror of the events timeline (compile pin). */
function toEmployerReportEventsOutput(events: EmployerReportEvents): EmployerReportEventsOutput {
  return {
    items: events.items.map((item) => ({
      kind: item.kind,
      occurredAt: item.occurredAt.toISOString(),
      jobId: item.jobId,
      candidateName: item.candidateName,
      deciderName: item.deciderName,
      toState: item.toState,
      bad: item.bad,
    })),
    totalCount: events.totalCount,
  };
}

export const getEmployerReportMarketTool = defineTool({
  kind: "read",
  name: "get_employer_report_market",
  scope: "analytics",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get the report's market snapshot",
  description:
    "Count candidates within each selected published job's preferences now. Start with this " +
    "for fit, new7d and salary bands. No comparable annual value gives null bands. Only two " +
    "or more visible published jobs yield a distinct union. " +
    SAME_NUMBERS_SENTENCE +
    " Continue with get_employer_report_flow, get_employer_report_trend and " +
    "get_employer_report_events.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobIds: jobIdsInput,
  },
  outputSchema: {
    // No dates in this shape — the db-side schema IS the boundary schema.
    market: employerMarketSnapshotSchema,
  },
  async handler({ jobIds }, ctx) {
    // Verbatim pass-through; the type annotation is the compile pin.
    const market: EmployerMarketSnapshot = await marketSnapshotForJobs(
      ctx.db,
      employerViewer(ctx.viewer),
      staffJobViewer(ctx),
      jobIds,
    );
    return { market };
  },
});

export const getEmployerReportFlowTool = defineTool({
  kind: "read",
  name: "get_employer_report_flow",
  scope: "analytics",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get the report's cohort flow",
  description:
    "Track progress through today for pairs entering a stage below considered during the " +
    "report period. Start with get_employer_report_market. The separate considered group " +
    "counts first matches once per job. An unmeasurable null count means no recorded match. " +
    "rateFromPrevious is null for a different group, a zero denominator or an increase. " +
    SAME_NUMBERS_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobIds: jobIdsInput,
    window: windowInput,
    timeZone: timeZoneInput,
  },
  outputSchema: {
    flow: employerFlowOutputSchema,
  },
  async handler({ jobIds, window, timeZone }, ctx) {
    const flow = await flowForJobs(ctx.db, employerViewer(ctx.viewer), staffJobViewer(ctx), {
      jobIds,
      window: window ?? "m1",
      timeZone: timeZone ?? "UTC",
    });
    return { flow: toEmployerFlowOutput(flow) };
  },
});

export const getEmployerReportTrendTool = defineTool({
  kind: "read",
  name: "get_employer_report_trend",
  scope: "analytics",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get the report's consideration trend",
  description:
    "Count first matches per job over time. Start with get_employer_report_market. Buckets " +
    "span a week for m1, two weeks for m3 or a month for m6. The last ends now. No recorded " +
    "matches means no points and measurable false. " +
    SAME_NUMBERS_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobIds: jobIdsInput,
    window: windowInput,
    timeZone: timeZoneInput,
  },
  outputSchema: {
    trend: employerTrendOutputSchema,
  },
  async handler({ jobIds, window, timeZone }, ctx) {
    const trend = await trendForJobs(ctx.db, employerViewer(ctx.viewer), staffJobViewer(ctx), {
      jobIds,
      window: window ?? "m1",
      timeZone: timeZone ?? "UTC",
    });
    return { trend: toEmployerTrendOutput(trend) };
  },
});

export const getEmployerReportEventsTool = defineTool({
  kind: "read",
  name: "get_employer_report_events",
  scope: "analytics",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get the report's dated events",
  description:
    "List dated events in the selected reporting period, newest first. Read " +
    "get_employer_report_market first. Events include publication, chats, first replies, " +
    "selections opened, first confirmed interviews and transitions. Declines and withdrawals " +
    "set bad. The latest " +
    REPORT_EVENTS_MAX +
    " appear and totalCount includes all. " +
    SAME_NUMBERS_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobIds: jobIdsInput,
    window: windowInput,
    timeZone: timeZoneInput,
  },
  outputSchema: {
    events: employerReportEventsOutputSchema,
  },
  async handler({ jobIds, window, timeZone }, ctx) {
    const events = await eventsForJobs(ctx.db, employerViewer(ctx.viewer), staffJobViewer(ctx), {
      jobIds,
      window: window ?? "m1",
      timeZone: timeZone ?? "UTC",
    });
    return { events: toEmployerReportEventsOutput(events) };
  },
});
