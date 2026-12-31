import {
  type DisclosureContext,
  type JobBriefCriteriaPayload,
  jobBriefCriteriaPayloadSchema,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { jobBriefCriteria, jobs } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The ONLY writers and readers of `job_brief_criteria` (ADR-0101-registered):
 * evaluation criteria derived from ONE brief version.
 *
 * ONE row per (job, brief version), and the truth is the UNIQUE —
 * {@link upsertJobBriefCriteria} targets it explicitly so a concurrent
 * derivation run updates the same row while any OTHER constraint violation
 * stays a loud failure. Rows for OLD brief versions are retained on purpose:
 * a stored fit report pins its `briefVersion` and must always be able to
 * resolve the exact criteria text it judged. The re-run suppression lives in
 * the `input_digest` comparison at the caller, not in the constraint.
 *
 * The payload is `jobBriefCriteriaPayloadSchema`-parsed on the way in AND on
 * the way out. Brief-derived text never leaves the employer realm — the
 * `job_briefs` disclosure boundary rides along.
 */

/** One criteria row, payload already parsed. */
export interface JobBriefCriteriaRecord {
  id: string;
  jobId: string;
  briefVersion: number;
  payload: JobBriefCriteriaPayload;
  inputDigest: string;
  modelId: string;
}

export interface UpsertJobBriefCriteriaInput {
  jobId: string;
  briefVersion: number;
  payload: JobBriefCriteriaPayload;
  /** sha256 over the derivation inputs — an unchanged digest is the caller's cue to skip the LLM. */
  inputDigest: string;
  modelId: string;
}

const selection = {
  id: jobBriefCriteria.id,
  jobId: jobBriefCriteria.jobId,
  briefVersion: jobBriefCriteria.briefVersion,
  payload: jobBriefCriteria.payload,
  inputDigest: jobBriefCriteria.inputDigest,
  modelId: jobBriefCriteria.modelId,
};

type SelectedRow = {
  id: string;
  jobId: string;
  briefVersion: number;
  payload: unknown;
  inputDigest: string;
  modelId: string;
};

const toEntry = (row: SelectedRow): JobBriefCriteriaRecord => ({
  id: row.id,
  jobId: row.jobId,
  briefVersion: row.briefVersion,
  payload: jobBriefCriteriaPayloadSchema.parse(row.payload),
  inputDigest: row.inputDigest,
  modelId: row.modelId,
});

const assertBriefVersion = (version: number): void => {
  if (!Number.isInteger(version) || version < 1) {
    throw new RangeError(`briefVersion ${version} must be a positive integer`);
  }
};

/**
 * Create or rebuild the (job, brief version) criteria row. The payload is
 * Zod-parsed BEFORE the transaction — a drifted shape writes nothing.
 *
 * The write is gated on job ownership IN the transaction: the row UNIQUE is
 * `(job_id, brief_version)` with no organization axis, so without this gate
 * a mis-contexted caller could overwrite another organization's derivation
 * (or mint a mis-owned row that starves the owner's digest short-circuit
 * forever). An invisible job (nonexistent, cross-organization, garbage id)
 * is ONE indistinguishable zero-write refusal — no existence oracle.
 */
export async function upsertJobBriefCriteria(
  db: AnyDb,
  context: DisclosureContext,
  input: UpsertJobBriefCriteriaInput,
): Promise<JobBriefCriteriaRecord> {
  if (!UUID_PATTERN.test(input.jobId)) throw new RangeError(`jobId ${input.jobId} is not a UUID`);
  assertBriefVersion(input.briefVersion);
  const payload = jobBriefCriteriaPayloadSchema.parse(input.payload);
  if (input.inputDigest.trim() === "") throw new RangeError("inputDigest must not be empty");
  if (input.modelId.trim() === "") throw new RangeError("modelId must not be empty");

  return await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, input.jobId), eq(jobs.organizationId, context.organizationId)))
      .limit(1);
    if (job === undefined) {
      throw new Error("no such job in this organization");
    }
    const [row] = await tx
      .insert(jobBriefCriteria)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        briefVersion: input.briefVersion,
        payload,
        inputDigest: input.inputDigest,
        modelId: input.modelId,
      })
      .onConflictDoUpdate({
        target: [jobBriefCriteria.jobId, jobBriefCriteria.briefVersion],
        set: {
          payload,
          inputDigest: input.inputDigest,
          modelId: input.modelId,
        },
      })
      .returning(selection);
    if (row === undefined) throw new Error("job brief criteria missing after upsert");
    return toEntry(row);
  });
}

/**
 * The criteria derived from one brief version, or `null` when that version
 * was never derived (the digest-miss cue for the cron, and the pending
 * face for the surface). `null` is also the one indistinguishable answer for
 * an invisible job — no existence oracle.
 */
export async function getJobBriefCriteria(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; briefVersion: number },
): Promise<JobBriefCriteriaRecord | null> {
  if (
    !UUID_PATTERN.test(input.jobId) ||
    !Number.isInteger(input.briefVersion) ||
    input.briefVersion < 1
  )
    return null;
  const [row] = await db
    .select(selection)
    .from(jobBriefCriteria)
    .where(
      and(
        eq(jobBriefCriteria.organizationId, context.organizationId),
        eq(jobBriefCriteria.jobId, input.jobId),
        eq(jobBriefCriteria.briefVersion, input.briefVersion),
      ),
    )
    .limit(1);
  return row === undefined ? null : toEntry(row);
}
