import {
  getDb,
  getJobBriefCriteria,
  getJobBriefRecord,
  getJobFitReport,
  resolveCandidateIdentitiesByPersonIds,
} from "@matchwire/db";
import type { DisclosureContext } from "@matchwire/schema";
import { buildJobFitView, type JobFitViewState } from "./lib/job-fit-view";

/**
 * The criteria inspection read: one (person × job) pair's
 * stored fit report joined with the criteria text it judged, resolved to
 * one of the surface's three faces — ready / pending / no-brief. Reads are
 * choke points only; brief-derived text stays inside the employer realm
 * (the caller is always a staff loader holding the organization context).
 * Generation never happens here — the cron writes, this read renders what
 * stands (show a pending state for a pair the scan has not reached).
 *
 * The ONE home of the disclosure-stage filter: every staff
 * reader of a fit report — the candidate detail's band and table, the
 * decision queue's summary, the decision detail — passes here, so a report
 * judged at `full` is withheld as pending while the organization's fold
 * currently answers `anonymous` (a withdrawal wins the fold, ADR-0200's
 * "every surface closes at once"); the consent choke's re-judge replaces it
 * with an anonymous-stage report. A report judged at `anonymous` renders at
 * both stages — its materials are a subset of what a `full` reader may see.
 */
export async function loadJobFitViewState(
  context: DisclosureContext,
  input: { jobId: string; personId: string },
): Promise<JobFitViewState> {
  const db = getDb();
  const report = await getJobFitReport(db, context, input);
  if (report !== null) {
    if (report.payload.disclosureLevel === "full") {
      const identity = await resolveCandidateIdentitiesByPersonIds(db, context, [input.personId]);
      if (identity.get(input.personId)?.level !== "full") return { kind: "pending" };
    }
    const criteria = await getJobBriefCriteria(db, context, {
      jobId: input.jobId,
      briefVersion: report.payload.briefVersion,
    });
    if (criteria !== null) {
      const fit = buildJobFitView(report.payload, criteria.payload, report.generatedAt);
      if (fit !== null) return { kind: "ready", fit };
    }
    return { kind: "pending" };
  }
  const brief = await getJobBriefRecord(db, context, input.jobId);
  const hasNoJudgingCriteria =
    brief === null || (brief.brief.meetCriteria === null && brief.brief.declineCriteria === null);
  if (hasNoJudgingCriteria) {
    return { kind: "no_brief" };
  }
  return { kind: "pending" };
}
