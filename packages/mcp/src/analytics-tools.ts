import {
  type EmployerActivitySummary,
  type EmployerActivityWindow,
  getEmployerActivitySummary,
  type JobFunnelSummary,
  listJobFunnelSummaries,
} from "@matchwire/db";
import {
  type EmployerActivitySummaryOutput,
  type EmployerActivityWindowOutput,
  employerActivitySummarySchema,
  type JobFunnelSummaryOutput,
  jobFunnelSummarySchema,
} from "@matchwire/schema";
import { z } from "zod";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { employerViewer } from "./employer-viewer";
import { staffJobViewer } from "./job-posting-tools";
import { defineTool, NO_SUBJECT } from "./tool";

/**
 * `getEmployerActivitySummary` and `listJobFunnelSummaries` in `@matchwire/db`
 * define the figures. Only the list takes pagination inputs. Neither tool
 * adds filters or custom time windows.
 *
 * - **Reads write nothing**: no impressions (viewing analytics is
 *   operational data, not ranked exposure under ADR-0072), no notifications.
 * - **No suppressed signal can leak**: the output shapes carry no field for
 *   negative/weak interest verbs or availability signals (ADR-0084) — the
 *   read models never even query them.
 */

/** Verbatim mirror of one report window (compile pin: db type in, schema type out). */
function toEmployerActivityWindow(window: EmployerActivityWindow): EmployerActivityWindowOutput {
  return {
    impressions: {
      total: window.impressions.total,
      bySurface: window.impressions.bySurface,
    },
    interestsReceived: window.interestsReceived,
    interestsSent: window.interestsSent,
    applications: window.applications,
    outcomes: window.outcomes,
  };
}

/** Verbatim mirror of the participation report (compile pin). */
function toEmployerActivitySummary(
  summary: EmployerActivitySummary,
): EmployerActivitySummaryOutput {
  return {
    total: toEmployerActivityWindow(summary.total),
    last30d: toEmployerActivityWindow(summary.last30d),
  };
}

/** Verbatim mirror of one funnel row; `reached` is the canonical eight-state shape. */
function toJobFunnelSummary(summary: JobFunnelSummary): JobFunnelSummaryOutput {
  return {
    jobId: summary.jobId,
    title: summary.title,
    published: summary.published,
    reached: summary.reached,
  };
}

export const getEmployerActivitySummaryTool = defineTool({
  kind: "read",
  name: "get_employer_activity_summary",
  scope: "analytics",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get the organization's activity summary",
  description:
    "Read company participation over all time and the last 30 days. Start with this for " +
    "distinct viewers by surface and overall, including staff viewing candidates, interest " +
    "received, proposals sent, selections opened and match outcomes. Counts of openings " +
    "survive erasure. Negative and private actions and availability signals are excluded. " +
    "For live job counts use list_job_pipelines. For stages reached use " +
    "list_job_funnel_summaries.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {},
  outputSchema: {
    summary: employerActivitySummarySchema,
  },
  async handler(_input, ctx) {
    const summary = await getEmployerActivitySummary(
      ctx.db,
      employerViewer(ctx.viewer),
      staffJobViewer(ctx),
    );
    return { summary: toEmployerActivitySummary(summary) };
  },
});

export const listJobFunnelSummariesTool = defineTool({
  kind: "read",
  name: "list_job_funnel_summaries",
  scope: "analytics",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "List the organization's per-job reached-stage funnels",
  description:
    "Count selections that reached each stage per visible job, including drafts, " +
    "newest job first. Confirmed interviews count toward interviewing even after " +
    "cancellation. Erasure keeps counts and jumps can skip stages. Use list_job_pipelines " +
    "for current states. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    funnels: z
      .array(jobFunnelSummarySchema)
      .describe("One page of the organization's per-job funnels, newest job first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ limit, cursor }, ctx) {
    const summaries = await listJobFunnelSummaries(
      ctx.db,
      employerViewer(ctx.viewer),
      staffJobViewer(ctx),
    );
    const page = pageFromArray(summaries, { limit, cursor, cursorKey: (summary) => summary.jobId });
    return { funnels: page.items.map(toJobFunnelSummary), nextCursor: page.nextCursor };
  },
});
