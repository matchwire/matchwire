import {
  getDb,
  getJobBriefCriteria,
  getEffectiveJobBriefRecord,
  isJudgeableBrief,
  type EffectiveJobBriefRecord,
  getJobFitReport,
  getOrgBriefDefaultsAtVersion,
  resolveCandidateIdentitiesByPersonIds,
} from "@matchwire/db";
import { type DisclosureContext, resolveOrgDefaultInheritance } from "@matchwire/schema";
import { buildJobFitView, type JobFitViewState } from "./lib/job-fit-view";

type Pair = { jobId: string; personId: string };

function withoutReport(record: EffectiveJobBriefRecord | null): JobFitViewState {
  return isJudgeableBrief(record) ? { kind: "pending" } : { kind: "no_brief" };
}

export async function loadJobFitViewState(
  context: DisclosureContext,
  input: Pair,
): Promise<JobFitViewState> {
  const fit = await loadStoredFit(context, input);
  return fit ?? withoutReport(await getEffectiveJobBriefRecord(getDb(), context, input.jobId));
}

// The composed text marks phrases to avoid in Japanese. Use the pinned rows
// for display so we can translate that label without parsing staff prose.
async function discussionNotes(context: DisclosureContext, record: EffectiveJobBriefRecord) {
  const notes: { kind: "talking" | "avoid"; text: string }[] = [];
  const authored = record.brief.talkingPoints;
  if (record.effective.talkingPoints !== authored) {
    const pinned = await getOrgBriefDefaultsAtVersion(getDb(), context, record.orgDefaultsVersion);
    const { rows } = resolveOrgDefaultInheritance(pinned, pinned, record.orgOverrides);
    for (const { row, override } of rows) {
      if (row.category !== "talking" && row.category !== "avoid") continue;
      if (override !== null && "suppressed" in override) continue;
      notes.push({ kind: row.category, text: override?.text ?? row.text });
    }
  }
  if (authored !== null) notes.push({ kind: "talking", text: authored });
  return notes;
}

/** Only the candidate detail needs current notes alongside the report's original criteria. */
export async function loadCandidateReview(context: DisclosureContext, input: Pair) {
  const [stored, record] = await Promise.all([
    loadStoredFit(context, input),
    getEffectiveJobBriefRecord(getDb(), context, input.jobId),
  ]);
  const fit = stored ?? withoutReport(record);
  if (record === null) return { fit };
  const { salaryLatitude, talkingPoints } = record.effective;
  if (salaryLatitude === null && talkingPoints === null) return { fit };
  return {
    fit,
    briefNotes: {
      version: record.version,
      salaryLatitude,
      talkingPoints: await discussionNotes(context, record),
    },
  };
}

/**
 * The criteria inspection read: one (person × job) pair's
 * stored fit report joined with the criteria text it judged, resolved to
 * ready or pending. Only a missing report returns null. Reads are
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
async function loadStoredFit(
  context: DisclosureContext,
  input: Pair,
): Promise<JobFitViewState | null> {
  const db = getDb();
  const report = await getJobFitReport(db, context, input);
  if (report === null) return null;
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
