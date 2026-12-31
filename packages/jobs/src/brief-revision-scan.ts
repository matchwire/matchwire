import {
  modelIdFor,
  type ProposeBriefRevisionDeps,
  proposeBriefRevision,
  type RevisionEvidenceLine,
} from "@matchwire/agent";
import {
  type AnyDb,
  ASSESSMENT_RUN_LOCALE,
  type BriefRevisionEvidenceEntry,
  briefRevisionInputDigest,
  countBriefRevisionEvidence,
  createPendingBriefRevisionProposal,
  displayedSeatState,
  getBriefRevisionAnchor,
  getBriefRevisionProposal,
  getJobBriefCriteria,
  getJobBriefRecord,
  jobs,
  latestDecidedBriefRevisionProposal,
  listBriefRevisionEvidence,
  organizations,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import {
  BRIEF_REVISION_MIN_EVIDENCE,
  type DisclosureContext,
  isClosedRequisitionState,
  JOB_BRIEF_FIELDS,
  JOB_PRIORITY,
} from "@matchwire/schema";
import { asc, eq } from "drizzle-orm";
import { spendLlmAttempt } from "./llm-spend";

/**
 * Only human approval can apply a proposed change to the brief. Show at most one open
 * proposal per job without sending notifications. Count evidence from the later of
 * the brief version and latest decision, and skip inputs already proposed. Leave
 * failed or empty proposals for tomorrow. Every call counts against
 * {@link MAX_REVISION_PROPOSALS_PER_RUN}, including failures. The daily ledger
 * records spend without blocking generation (ADR-0199).
 */

/** The Graphile task identifier (crontab + task list). */
export const BRIEF_REVISION_SCAN_TASK = "agent:brief_revision_scan";

/**
 * Daily at 21:00 UTC = 06:00 JST — the SAFETY NET, not the main path: the
 * job-fit shell chains this task on completion, so a normal night runs it
 * right after the fit walk and proposals see settled reports. This cron row
 * only catches a night whose chain was lost. Deep-night JST per ADR-0198's
 * maintenance class; UTC value, JST intent.
 */
export const BRIEF_REVISION_SCAN_SCHEDULE = "0 21 * * *";
export const BRIEF_REVISION_SCAN_CRON = `${BRIEF_REVISION_SCAN_SCHEDULE} ${BRIEF_REVISION_SCAN_TASK} ?priority=${JOB_PRIORITY.sweep}`;

/** Hard ceiling on generation ATTEMPTS in one run, across every organization (failures included). */
const MAX_REVISION_PROPOSALS_PER_RUN = 20;

/** Injectable seams (defaults are the real ones). */
export interface BriefRevisionScanDeps {
  /** The run's "now" — `generated_at` for every proposal of this run. */
  now?: () => Date;
  /** The proposal LLM seam's deps (tests inject `extract`). */
  propose?: ProposeBriefRevisionDeps;
}

/** One run's observable outcome (the worker logs it — the `JobFitScanResult` stance). */
export interface BriefRevisionScanResult {
  /** Organizations visited. */
  organizations: number;
  /** Jobs visited (skips included). */
  jobs: number;
  /** Generation LLM ATTEMPTS (spend), successes included. */
  attempts: number;
  /** Proposals stored as pending. */
  proposed: number;
  /** Jobs skipped before any spend, by reason. */
  skipped: {
    /** Evidence since the anchor below the threshold — silence by design. */
    threshold: number;
    /** A pending proposal already stands (one per job). */
    pending: number;
    /** The latest decided proposal already answered this exact input digest. */
    digest: number;
    /** The seat reads filled/closed. */
    closed: number;
    /** No brief saved (or an all-empty document — reader-equivalent). */
    noBrief: number;
  };
  /** Model outputs the seatings discarded, summed over the run (count only). */
  seatDropped: number;
  /** LLM failure band — nothing stored, tomorrow retries. */
  failed: number;
}

/** The db entry → prompt-line projection (refs and labels only; the note rides as untrusted data). */
function toEvidenceLine(entry: BriefRevisionEvidenceEntry): RevisionEvidenceLine {
  return {
    id: entry.id,
    kind:
      entry.source === "decline"
        ? `decline:${entry.kind}`
        : `evaluation:${entry.grade ?? "ungraded"}`,
    note: entry.note ?? "",
    occurredAt: entry.occurredAt.toISOString(),
  };
}

/** The daily run. Organization-driven; deterministic walk order; ceilings count attempts. */
export async function runBriefRevisionScan(
  db: AnyDb,
  deps: BriefRevisionScanDeps = {},
): Promise<BriefRevisionScanResult> {
  const now = deps.now?.() ?? new Date();
  const locale = ASSESSMENT_RUN_LOCALE;
  const result: BriefRevisionScanResult = {
    organizations: 0,
    jobs: 0,
    attempts: 0,
    proposed: 0,
    skipped: { threshold: 0, pending: 0, digest: 0, closed: 0, noBrief: 0 },
    seatDropped: 0,
    failed: 0,
  };
  const orgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .orderBy(asc(organizations.createdAt), asc(organizations.id));

  walk: for (const org of orgs) {
    result.organizations += 1;
    const context: DisclosureContext = { organizationId: org.id };
    const orgJobs = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.organizationId, org.id))
      .orderBy(asc(jobs.createdAt), asc(jobs.id));

    for (const job of orgJobs) {
      if (result.attempts >= MAX_REVISION_PROPOSALS_PER_RUN) break walk;
      result.jobs += 1;

      const record = await getJobBriefRecord(db, context, job.id);
      if (record === null || JOB_BRIEF_FIELDS.every((field) => record.brief[field] === null)) {
        result.skipped.noBrief += 1;
        continue;
      }
      // Only a CURRENT-version pending blocks the job. A pending staled by a
      // manual brief edit (its approval refuses `brief_moved`) falls through:
      // the next successful generation supersedes it inside the create choke
      // — the moved proposal never squats, exactly as the panel promises.
      const surfaced = await getBriefRevisionProposal(db, context, job.id);
      if (surfaced?.status === "pending" && surfaced.briefVersion === record.version) {
        result.skipped.pending += 1;
        continue;
      }
      const seat = await displayedSeatState(db, context, job.id);
      if (seat === null || isClosedRequisitionState(seat)) {
        result.skipped.closed += 1;
        continue;
      }
      const anchor = await getBriefRevisionAnchor(db, context, {
        jobId: job.id,
        briefVersion: record.version,
      });
      if (anchor === null) {
        result.skipped.noBrief += 1;
        continue;
      }
      const count = await countBriefRevisionEvidence(db, context, { jobId: job.id, since: anchor });
      if (count < BRIEF_REVISION_MIN_EVIDENCE) {
        result.skipped.threshold += 1;
        continue;
      }
      const evidence = await listBriefRevisionEvidence(db, context, {
        jobId: job.id,
        since: anchor,
      });
      const inputDigest = briefRevisionInputDigest(record.version, evidence, locale);
      const decided = await latestDecidedBriefRevisionProposal(db, context, job.id);
      if (decided?.inputDigest === inputDigest) {
        result.skipped.digest += 1;
        continue;
      }
      const criteria = await getJobBriefCriteria(db, context, {
        jobId: job.id,
        briefVersion: record.version,
      });

      result.attempts += 1;
      const seated = await spendLlmAttempt(db, { lane: "brief_revision", now }, () =>
        proposeBriefRevision(
          {
            brief: record.brief,
            criteria: criteria?.payload.criteria ?? [],
            evidence: evidence.map(toEvidenceLine),
            locale,
          },
          { telemetry: telemetrySettings("propose-brief-revision"), ...deps.propose },
        ),
      );
      if (seated === null) {
        result.failed += 1;
        continue;
      }
      result.seatDropped += seated.dropped;
      if (seated.items.length === 0) continue; // every item dropped — an empty proposal is never stored
      await createPendingBriefRevisionProposal(db, context, {
        jobId: job.id,
        briefVersion: record.version,
        payload: { items: seated.items },
        inputDigest,
        modelId: modelIdFor("fast"),
        generatedAt: now,
      });
      result.proposed += 1;
    }
  }
  return result;
}

export async function runBriefRevisionScanTask(db: AnyDb): Promise<BriefRevisionScanResult> {
  return await runBriefRevisionScan(db);
}
