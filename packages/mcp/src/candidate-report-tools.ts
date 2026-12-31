import { getCandidateReport, getPersonTimeZone } from "@matchwire/db";
import {
  type CandidateReport,
  type CandidateReportOutput,
  candidateReportOutputSchema,
  REPORT_EVENTS_MAX,
  reportWindowSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { CONNECTED_PERSON_ID, defineTool, ToolRefusedError } from "./tool";

/**
 * Use one report read with the candidate's saved time zone (UTC by default). All sections
 * need the same time window and highlight as the web page. The market count has no
 * window, so use `count_jobs_in_frame` for it. Employer tools also use the analytics
 * scope. They need their own realm check to keep candidate credentials out (ADR-0171).
 */

/** Diagnostic-only text: the wire's refusal comes from the catalog, never `Error.message`. */
const NO_SUCH_PERSON_MESSAGE = "no such person";

/**
 * ISO projection of the report onto the wire's key set (compile pin: db type
 * in, schema type out — the `toEmployer*Output` posture). Every non-instant
 * field passes through unchanged; the instants become the ISO strings the
 * wire actually carries.
 */
export function toCandidateReportOutput(report: CandidateReport): CandidateReportOutput {
  return {
    window: report.window,
    windowStart: report.windowStart.toISOString(),
    generatedAt: report.generatedAt.toISOString(),
    events: {
      items: report.events.items.map((item) => ({
        kind: item.kind,
        occurredAt: item.occurredAt.toISOString(),
        jobId: item.jobId,
        candidacyId: item.candidacyId,
        toState: item.toState,
      })),
      totalCount: report.events.totalCount,
    },
    highlight:
      report.highlight === null
        ? null
        : {
            jobId: report.highlight.jobId,
            candidacyId: report.highlight.candidacyId,
            stage: report.highlight.stage,
            entries: report.highlight.entries.map((entry) => ({
              stage: entry.stage,
              occurredAt: entry.occurredAt.toISOString(),
            })),
          },
    status: report.status,
    quietBreakdown: report.quietBreakdown,
  };
}

export const getCandidateReportTool = defineTool({
  kind: "read",
  name: "get_candidate_report",
  scope: "analytics",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Get the person's own activity report",
  description:
    "Read the person's job search report for a period. " +
    FIRST_MOVE_ANCHOR +
    " this to review progress. The report uses the same figures as the person's page, " +
    "including the newest " +
    REPORT_EVENTS_MAX +
    " events, totalCount for all events, a highlight and the status. The default is the last " +
    "month in the saved time zone or UTC. Reading records no impressions and sends no " +
    "notifications.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    window: reportWindowSchema
      .optional()
      .describe(
        "Report window (m1 / m3 / m6); omitted = m1 — the same default the web reports page uses.",
      ),
  },
  outputSchema: {
    report: candidateReportOutputSchema,
  },
  async handler({ personId, window }, ctx) {
    // The web loader's own argument derivation (`loadReportPage`), in the same
    // order: saved zone, then the one windowed read.
    const timeZone = (await getPersonTimeZone(ctx.db, personId)) ?? "UTC";
    const report = await getCandidateReport(ctx.db, {
      personId,
      window: window ?? "m1",
      timeZone,
    });
    if (report === null) {
      // The read model's ONE answer for an erased or garbage id — mapped to
      // the surface's one not_found shape. A caller can name only itself, so
      // this is never an existence oracle.
      throw new ToolRefusedError(
        NO_SUCH_PERSON_MESSAGE,
        { code: "not_found" },
        { key: "not_found", values: { resource: "person" } },
      );
    }
    return { report: toCandidateReportOutput(report) };
  },
});
