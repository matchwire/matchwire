import {
  BRIEF_REVISION_EVIDENCE_WINDOW,
  type BriefRevisionProposalPayload,
  briefRevisionProposalPayloadSchema,
  type BriefRevisionStatus,
  briefRevisionStatusSchema,
  composeBriefRevision,
  type DisclosureContext,
  type EvaluationGrade,
  evaluationGradeSchema,
  JOB_FIT_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  type JobBrief,
  jobBriefSchema,
  type MatchDeclineKind,
  matchDeclineKindSchema,
} from "@matchwire/schema";
import { and, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { saveJobBrief } from "./job-briefs";
import { enqueueJobInTx } from "./queue";
import {
  candidacies,
  candidateEvaluations,
  jobBriefRevisionProposals,
  jobBriefs,
  jobBriefVersions,
  jobs,
  matchDeclines,
  requisitions,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * THE read/write choke for `job_brief_revision_proposals`: the
 * accumulated decline reasons and evaluation notes of one job, folded by the
 * daily scan into ONE pending human-approvable proposal per job. Nothing
 * changes without approval; approval composes the chosen items and saves
 * through `saveJobBrief` in the SAME transaction (version bump + version row +
 * ADR-0146 lint stay the one entry path), then atomically enqueues the fit
 * re-judgment (`agent:job_fit_rejudge`).
 *
 * Evidence stays refs-only: the payload names `match_declines` /
 * `candidate_evaluations` row ids and never copies note text — a person's
 * erasure cascades their source rows and the display degrades to a count.
 * Reads are org-scoped and bounded; the candidate realm has no path here.
 */

export type BriefRevisionRefusalReason =
  | "job_not_found"
  | "proposal_not_found"
  | "brief_moved"
  | "items_empty";

/** Typed refusal — zero writes. `proposal_not_found` is ONE indistinguishable answer for invisible and already-decided proposals (no existence oracle). */
export class BriefRevisionRefusedError extends Error {
  override name = "BriefRevisionRefusedError";
  constructor(
    readonly reason: BriefRevisionRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<BriefRevisionRefusalReason, string> = {
  job_not_found: "no such job in this organization",
  proposal_not_found: "no pending proposal answers this id in this organization",
  brief_moved: "the brief moved past the proposed version — the next scan re-proposes",
  items_empty: "an approval must select at least one proposed item",
};

function refuse(reason: BriefRevisionRefusalReason): never {
  throw new BriefRevisionRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

export interface BriefRevisionProposalRecord {
  id: string;
  jobId: string;
  briefVersion: number;
  payload: BriefRevisionProposalPayload;
  inputDigest: string;
  modelId: string;
  generatedAt: Date;
  status: BriefRevisionStatus;
  decidedAt: Date | null;
}

const selection = {
  id: jobBriefRevisionProposals.id,
  jobId: jobBriefRevisionProposals.jobId,
  briefVersion: jobBriefRevisionProposals.briefVersion,
  payload: jobBriefRevisionProposals.payload,
  inputDigest: jobBriefRevisionProposals.inputDigest,
  modelId: jobBriefRevisionProposals.modelId,
  generatedAt: jobBriefRevisionProposals.generatedAt,
  status: jobBriefRevisionProposals.status,
  decidedAt: jobBriefRevisionProposals.decidedAt,
} as const;

type SelectedRow = Omit<BriefRevisionProposalRecord, "payload" | "status"> & {
  payload: unknown;
  status: string;
};

/** Boundary parse on the way out — a stored row never bypasses the contract. */
function toRecord(row: SelectedRow): BriefRevisionProposalRecord {
  return {
    ...row,
    payload: briefRevisionProposalPayloadSchema.parse(row.payload),
    status: briefRevisionStatusSchema.parse(row.status),
  };
}

export interface CreateBriefRevisionProposalInput {
  jobId: string;
  briefVersion: number;
  payload: BriefRevisionProposalPayload;
  inputDigest: string;
  modelId: string;
  generatedAt: Date;
}

/**
 * Store one freshly generated proposal as THE job's pending proposal. On an
 * existing pending row: an identical `input_digest` is a no-op (same grounds
 * never re-propose); a different digest supersedes the old row and inserts
 * the new one in the same transaction — a proposal staled by a manual brief
 * edit never squats.
 */
export async function createPendingBriefRevisionProposal(
  db: AnyDb,
  context: DisclosureContext,
  input: CreateBriefRevisionProposalInput,
): Promise<BriefRevisionProposalRecord> {
  const payload = briefRevisionProposalPayloadSchema.parse(input.payload);
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, input.jobId);
    const [pending] = await tx
      .select(selection)
      .from(jobBriefRevisionProposals)
      .where(
        and(
          eq(jobBriefRevisionProposals.organizationId, context.organizationId),
          eq(jobBriefRevisionProposals.jobId, input.jobId),
          eq(jobBriefRevisionProposals.status, "pending"),
        ),
      )
      .limit(1)
      .for("update");
    if (pending !== undefined) {
      if (pending.inputDigest === input.inputDigest) return toRecord(pending);
      await tx
        .update(jobBriefRevisionProposals)
        .set({
          status: "superseded",
          decidedAt: input.generatedAt,
          updatedAt: new Date(),
        })
        .where(eq(jobBriefRevisionProposals.id, pending.id));
    }
    const [inserted] = await tx
      .insert(jobBriefRevisionProposals)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        briefVersion: input.briefVersion,
        payload,
        inputDigest: input.inputDigest,
        modelId: input.modelId,
        generatedAt: input.generatedAt,
        status: "pending",
      })
      .returning(selection);
    if (inserted === undefined) throw new Error("proposal insert returned no row");
    return toRecord(inserted);
  });
}

/**
 * The jobs-row lock doubles as the serializer against concurrent writers (the
 * `saveJobBrief` stance). Lock order: a writer that locks more than one of
 * the jobs row, the `job_briefs` row and a proposal row takes the jobs row
 * FIRST — one that reaches for it after a proposal or brief row deadlocks
 * against the writers that hold it. A dismissal locks the proposal row alone.
 */
async function requireVisibleJob(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  invisible: BriefRevisionRefusalReason = "job_not_found",
): Promise<void> {
  if (UUID_PATTERN.test(jobId)) {
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, context.organizationId)))
      .limit(1)
      .for("update");
    if (job !== undefined) return;
  }
  refuse(invisible);
}

/**
 * Lock and load THE pending proposal by id, on the job the caller named — one
 * indistinguishable refusal for invisible, decided, and another job's row
 * (both entrances, the screen's action and the employer MCP tools, name the
 * job they stand on, so a proposal id can never be replayed across jobs).
 */
async function requirePendingProposal(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  proposalId: string,
): Promise<SelectedRow> {
  if (!UUID_PATTERN.test(jobId) || !UUID_PATTERN.test(proposalId)) refuse("proposal_not_found");
  const [row] = await tx
    .select(selection)
    .from(jobBriefRevisionProposals)
    .where(
      and(
        eq(jobBriefRevisionProposals.organizationId, context.organizationId),
        eq(jobBriefRevisionProposals.jobId, jobId),
        eq(jobBriefRevisionProposals.id, proposalId),
        eq(jobBriefRevisionProposals.status, "pending"),
      ),
    )
    .limit(1)
    .for("update");
  if (row === undefined) refuse("proposal_not_found");
  return row;
}

export interface ApproveBriefRevisionInput {
  /** The job the proposal must belong to — a pending row of another job answers `proposal_not_found`. */
  jobId: string;
  proposalId: string;
  /** The payload item ids the human checked — the ONLY client input; text recomputes from the stored payload. */
  itemIds: readonly string[];
  now?: Date;
}

export interface ApprovedBriefRevision {
  jobId: string;
  /** The brief version the approval created. */
  version: number;
  appliedItemIds: string[];
}

/**
 * Approve the pending proposal — ONE transaction end to end: jobs-row lock
 * (first, the order every brief writer shares; an invisible job answers the
 * same `proposal_not_found`) → pending check →
 * brief-version match check (`brief_moved` when a manual edit ran ahead) →
 * compose the SELECTED items from the stored payload (never client text) →
 * `saveJobBrief` inside this transaction (version bump + version row + ADR-0146
 * lint) → decide the row (`approved`) → atomically enqueue
 * `agent:job_fit_rejudge`. Any
 * failure — including a `JobBriefProhibitedError` from a lexicon revised
 * after generation — rolls the whole thing back: the proposal stays pending
 * and nothing is written.
 */
export async function approveBriefRevisionProposal(
  db: AnyDb,
  context: DisclosureContext,
  input: ApproveBriefRevisionInput,
): Promise<ApprovedBriefRevision> {
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, input.jobId, "proposal_not_found");
    const proposalRow = await requirePendingProposal(tx, context, input.jobId, input.proposalId);
    const payload = briefRevisionProposalPayloadSchema.parse(proposalRow.payload);
    const [briefRow] = await tx
      .select()
      .from(jobBriefs)
      .where(
        and(
          eq(jobBriefs.jobId, proposalRow.jobId),
          eq(jobBriefs.organizationId, context.organizationId),
        ),
      )
      .limit(1)
      .for("update");
    if (briefRow === undefined || briefRow.version !== proposalRow.briefVersion) {
      refuse("brief_moved");
    }
    const chosen = new Set(input.itemIds);
    const items = payload.items.filter((item) => chosen.has(item.id));
    if (items.length === 0) refuse("items_empty");
    const brief: JobBrief = jobBriefSchema.parse({
      meetCriteria: briefRow.meetCriteria,
      declineCriteria: briefRow.declineCriteria,
      salaryLatitude: briefRow.salaryLatitude,
      talkingPoints: briefRow.talkingPoints,
    });
    const composed = composeBriefRevision(brief, items);
    const { version } = await saveJobBrief(tx, context, {
      jobId: proposalRow.jobId,
      brief: composed,
    });
    const appliedItemIds = items.map((item) => item.id);
    await tx
      .update(jobBriefRevisionProposals)
      .set({
        status: "approved",
        decidedAt: now,
        updatedAt: now,
      })
      .where(eq(jobBriefRevisionProposals.id, proposalRow.id));
    await enqueueJobInTx(
      tx,
      JOB_FIT_REJUDGE_TASK,
      { organizationId: context.organizationId, jobId: proposalRow.jobId },
      { maxAttempts: JOB_FIT_REJUDGE_MAX_ATTEMPTS, jobKey: jobFitRejudgeJobKey(proposalRow.jobId) },
    );
    return { jobId: proposalRow.jobId, version, appliedItemIds };
  });
}

export interface DismissBriefRevisionInput {
  /** The job the proposal must belong to — a pending row of another job answers `proposal_not_found`. */
  jobId: string;
  proposalId: string;
  now?: Date;
}

/** Dismiss the pending proposal — a decision on record (`decided_at`), and the anchor for future counting. */
export async function dismissBriefRevisionProposal(
  db: AnyDb,
  context: DisclosureContext,
  input: DismissBriefRevisionInput,
): Promise<BriefRevisionProposalRecord> {
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const row = await requirePendingProposal(tx, context, input.jobId, input.proposalId);
    const [updated] = await tx
      .update(jobBriefRevisionProposals)
      .set({ status: "dismissed", decidedAt: now, updatedAt: now })
      .where(eq(jobBriefRevisionProposals.id, row.id))
      .returning(selection);
    if (updated === undefined) throw new Error("proposal dismiss returned no row");
    return toRecord(updated);
  });
}

/**
 * The job's ONE surfaced proposal: the pending row when it exists (the
 * partial unique guarantees at most one), else the most recently generated
 * decided row, else `null`. An invisible job reads as `null` — no existence
 * oracle.
 */
export async function getBriefRevisionProposal(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<BriefRevisionProposalRecord | null> {
  if (!UUID_PATTERN.test(jobId)) return null;
  const [row] = await db
    .select(selection)
    .from(jobBriefRevisionProposals)
    .where(
      and(
        eq(jobBriefRevisionProposals.organizationId, context.organizationId),
        eq(jobBriefRevisionProposals.jobId, jobId),
      ),
    )
    .orderBy(
      desc(sql`(${jobBriefRevisionProposals.status} = 'pending')`),
      desc(jobBriefRevisionProposals.generatedAt),
      desc(jobBriefRevisionProposals.id),
    )
    .limit(1);
  return row === undefined ? null : toRecord(row);
}

/** The latest DECIDED proposal's anchor material: `decided_at` + `input_digest` (the scan's renag stop). */
export async function latestDecidedBriefRevisionProposal(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<{ decidedAt: Date; inputDigest: string; status: BriefRevisionStatus } | null> {
  if (!UUID_PATTERN.test(jobId)) return null;
  const [row] = await db
    .select({
      decidedAt: jobBriefRevisionProposals.decidedAt,
      inputDigest: jobBriefRevisionProposals.inputDigest,
      status: jobBriefRevisionProposals.status,
    })
    .from(jobBriefRevisionProposals)
    .where(
      and(
        eq(jobBriefRevisionProposals.organizationId, context.organizationId),
        eq(jobBriefRevisionProposals.jobId, jobId),
        ne(jobBriefRevisionProposals.status, "pending"),
      ),
    )
    .orderBy(desc(jobBriefRevisionProposals.decidedAt), desc(jobBriefRevisionProposals.id))
    .limit(1);
  if (row === undefined || row.decidedAt === null) return null;
  return {
    decidedAt: row.decidedAt,
    inputDigest: row.inputDigest,
    status: briefRevisionStatusSchema.parse(row.status),
  };
}

/**
 * The evidence counter's cut line: the time the CURRENT brief version
 * was saved vs the latest decided proposal's decision time, whichever is
 * later. Approval, dismissal and manual revision each restart the count —
 * the same grounds never nag twice. `null` when the version row is missing
 * (an unsaved brief has no anchor — the scan skips it earlier anyway).
 */
export async function getBriefRevisionAnchor(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; briefVersion: number },
): Promise<Date | null> {
  if (!UUID_PATTERN.test(input.jobId)) return null;
  const [versionRow] = await db
    .select({ createdAt: jobBriefVersions.createdAt })
    .from(jobBriefVersions)
    .where(
      and(
        eq(jobBriefVersions.organizationId, context.organizationId),
        eq(jobBriefVersions.jobId, input.jobId),
        eq(jobBriefVersions.version, input.briefVersion),
      ),
    )
    .limit(1);
  if (versionRow === undefined) return null;
  const decided = await latestDecidedBriefRevisionProposal(db, context, input.jobId);
  if (decided === null || decided.decidedAt < versionRow.createdAt) return versionRow.createdAt;
  return decided.decidedAt;
}

// --- Evidence reads (the proposal's input universe) --------------------------

/**
 * One evidence row, refs-only at rest: the id is what a payload names, and
 * this shape is what the prompt and the disclosure detail render. Decline
 * rows count in EVERY lifecycle state (released/lapsed included — the
 * history of decisions actually taken); evaluations count only with a
 * non-empty note (a bare grade states no reusable pattern).
 */
export type BriefRevisionEvidenceEntry =
  | {
      id: string;
      source: "decline";
      kind: MatchDeclineKind;
      note: string | null;
      occurredAt: Date;
    }
  | {
      id: string;
      source: "evaluation";
      grade: EvaluationGrade | null;
      note: string;
      occurredAt: Date;
    };

/** Persons with ANY candidacy on this job — state-agnostic (the decisions were real regardless of where the candidacy went). */
function candidacyPersonExists(context: DisclosureContext, jobId: string) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${candidacies}
    INNER JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
    WHERE ${candidacies.organizationId} = ${context.organizationId}
      AND ${candidacies.personId} = ${candidateEvaluations.personId}
      AND ${requisitions.jobId} = ${jobId}
  )`;
}

/**
 * Count the job's evidence rows newer than `since` — the threshold read
 * (cheap, no rows materialized). The same universe as
 * {@link listBriefRevisionEvidence}, by construction.
 */
export async function countBriefRevisionEvidence(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; since: Date },
): Promise<number> {
  if (!UUID_PATTERN.test(input.jobId)) return 0;
  const [declineRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(matchDeclines)
    .where(
      and(
        eq(matchDeclines.organizationId, context.organizationId),
        eq(matchDeclines.jobId, input.jobId),
        gt(matchDeclines.createdAt, input.since),
      ),
    );
  const [evaluationRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(candidateEvaluations)
    .where(
      and(
        eq(candidateEvaluations.organizationId, context.organizationId),
        ne(candidateEvaluations.note, ""),
        gt(candidateEvaluations.updatedAt, input.since),
        candidacyPersonExists(context, input.jobId),
      ),
    );
  return (declineRow?.count ?? 0) + (evaluationRow?.count ?? 0);
}

/**
 * The job's evidence rows newer than `since`, newest first, bounded by
 * `BRIEF_REVISION_EVIDENCE_WINDOW` — exactly what the generation prompt
 * receives (and therefore exactly what the digest hashes).
 */
export async function listBriefRevisionEvidence(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; since: Date; limit?: number },
): Promise<BriefRevisionEvidenceEntry[]> {
  if (!UUID_PATTERN.test(input.jobId)) return [];
  const limit = input.limit ?? BRIEF_REVISION_EVIDENCE_WINDOW;
  const declineRows = await db
    .select({
      id: matchDeclines.id,
      kind: matchDeclines.kind,
      note: matchDeclines.note,
      occurredAt: matchDeclines.createdAt,
    })
    .from(matchDeclines)
    .where(
      and(
        eq(matchDeclines.organizationId, context.organizationId),
        eq(matchDeclines.jobId, input.jobId),
        gt(matchDeclines.createdAt, input.since),
      ),
    )
    .orderBy(desc(matchDeclines.createdAt), matchDeclines.id)
    .limit(limit);
  const evaluationRows = await db
    .select({
      id: candidateEvaluations.id,
      grade: candidateEvaluations.grade,
      note: candidateEvaluations.note,
      occurredAt: candidateEvaluations.updatedAt,
    })
    .from(candidateEvaluations)
    .where(
      and(
        eq(candidateEvaluations.organizationId, context.organizationId),
        ne(candidateEvaluations.note, ""),
        gt(candidateEvaluations.updatedAt, input.since),
        candidacyPersonExists(context, input.jobId),
      ),
    )
    .orderBy(desc(candidateEvaluations.updatedAt), candidateEvaluations.id)
    .limit(limit);
  const merged: BriefRevisionEvidenceEntry[] = [
    ...declineRows.map(
      (row): BriefRevisionEvidenceEntry => ({
        id: row.id,
        source: "decline",
        kind: matchDeclineKindSchema.parse(row.kind),
        note: row.note,
        occurredAt: row.occurredAt,
      }),
    ),
    ...evaluationRows.map(
      (row): BriefRevisionEvidenceEntry => ({
        id: row.id,
        source: "evaluation",
        grade: row.grade === null ? null : evaluationGradeSchema.parse(row.grade),
        note: row.note,
        occurredAt: row.occurredAt,
      }),
    ),
  ];
  merged.sort(
    (a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || a.id.localeCompare(b.id),
  );
  return merged.slice(0, limit);
}

function newestFirst(b: BriefRevisionEvidenceEntry, a: BriefRevisionEvidenceEntry) {
  return b.occurredAt.getTime() - a.occurredAt.getTime() || a.id.localeCompare(b.id);
}

/**
 * Resolve a stored payload's `evidenceRefs` for display: the rows that still
 * exist, org-scoped. A ref whose source row was erased simply does not come
 * back — the caller renders the difference as the number of erased records (count
 * only, never a reconstruction).
 */
export async function resolveBriefRevisionEvidence(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; ids: readonly string[] },
): Promise<BriefRevisionEvidenceEntry[]> {
  if (!UUID_PATTERN.test(input.jobId)) return [];
  const ids = [...new Set(input.ids.filter((id) => UUID_PATTERN.test(id)))];
  if (ids.length === 0) return [];
  const declineRows = await db
    .select({
      id: matchDeclines.id,
      kind: matchDeclines.kind,
      note: matchDeclines.note,
      occurredAt: matchDeclines.createdAt,
    })
    .from(matchDeclines)
    .where(
      and(
        eq(matchDeclines.organizationId, context.organizationId),
        eq(matchDeclines.jobId, input.jobId),
        inArray(matchDeclines.id, ids),
      ),
    )
    .limit(ids.length);
  const evaluationRows = await db
    .select({
      id: candidateEvaluations.id,
      grade: candidateEvaluations.grade,
      note: candidateEvaluations.note,
      occurredAt: candidateEvaluations.updatedAt,
    })
    .from(candidateEvaluations)
    .where(
      and(
        eq(candidateEvaluations.organizationId, context.organizationId),
        inArray(candidateEvaluations.id, ids),
      ),
    )
    .limit(ids.length);
  const merged: BriefRevisionEvidenceEntry[] = [
    ...declineRows.map(
      (row): BriefRevisionEvidenceEntry => ({
        id: row.id,
        source: "decline",
        kind: matchDeclineKindSchema.parse(row.kind),
        note: row.note,
        occurredAt: row.occurredAt,
      }),
    ),
    ...evaluationRows.map(
      (row): BriefRevisionEvidenceEntry => ({
        id: row.id,
        source: "evaluation",
        grade: row.grade === null ? null : evaluationGradeSchema.parse(row.grade),
        note: row.note,
        occurredAt: row.occurredAt,
      }),
    ),
  ];
  merged.sort((a, b) => newestFirst(b, a));
  return merged;
}
