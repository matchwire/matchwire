import {
  type CandidateJobAssessmentPayload,
  candidateJobAssessmentPayloadSchema,
  type DisclosureContext,
  SUGGESTED_ASSESSMENT_GAP_KINDS,
  storedCandidateJobAssessmentPayloadSchema,
} from "@matchwire/schema";
import { and, asc, desc, eq, or, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import {
  type PersonRecordViewer,
  personRecordOrganizationCondition,
} from "./person-record-visibility";
import { candidateJobAssessments, jobs } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Keep one assessment per organization, job and person. A duplicate may update the record
 * but other constraint failures must propagate. Validate known fields on reads so
 * unsupported gaps cannot reach a profile suggestion. Reads drop a key that
 * the contract no longer has.
 */

/** One assessment row, payload already parsed. */
export interface CandidateJobAssessment {
  id: string;
  jobId: string;
  personId: string;
  payload: ReturnType<typeof storedCandidateJobAssessmentPayloadSchema.parse>;
  inputDigest: string;
  generatedAt: Date;
}

export interface UpsertCandidateJobAssessmentInput {
  personId: string;
  jobId: string;
  payload: CandidateJobAssessmentPayload;
  /** sha256 over the projected materials — an unchanged digest is the caller's cue to skip the pair. */
  inputDigest: string;
  generatedAt?: Date;
}

export interface GetCandidateJobAssessmentInput {
  personId: string;
  jobId: string;
}

const assertUuid = (name: string, value: string): void => {
  if (!UUID_PATTERN.test(value)) throw new RangeError(`${name} ${value} is not a UUID`);
};

const selection = {
  id: candidateJobAssessments.id,
  jobId: candidateJobAssessments.jobId,
  personId: candidateJobAssessments.personId,
  payload: candidateJobAssessments.payload,
  inputDigest: candidateJobAssessments.inputDigest,
  generatedAt: candidateJobAssessments.generatedAt,
};

type SelectedRow = {
  id: string;
  jobId: string;
  personId: string;
  payload: unknown;
  inputDigest: string;
  generatedAt: Date;
};

const toEntry = (row: SelectedRow): CandidateJobAssessment => ({
  id: row.id,
  jobId: row.jobId,
  personId: row.personId,
  payload: storedCandidateJobAssessmentPayloadSchema.parse(row.payload),
  inputDigest: row.inputDigest,
  generatedAt: row.generatedAt,
});

/**
 * Create or rebuild the pair's ONE assessment row.
 *
 * The payload is Zod-parsed BEFORE the transaction — a drifted shape writes nothing. `onConflictDoUpdate`
 * names the pair UNIQUE as its target so any other constraint violation still throws instead of being
 * swallowed as "already assessed".
 */
export async function upsertCandidateJobAssessment(
  db: AnyDb,
  context: DisclosureContext,
  input: UpsertCandidateJobAssessmentInput,
): Promise<CandidateJobAssessment> {
  assertUuid("personId", input.personId);
  assertUuid("jobId", input.jobId);
  const payload = candidateJobAssessmentPayloadSchema.parse(input.payload);
  if (input.inputDigest.trim() === "") throw new RangeError("inputDigest must not be empty");
  const generatedAt = input.generatedAt ?? new Date();

  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .insert(candidateJobAssessments)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        personId: input.personId,
        payload,
        inputDigest: input.inputDigest,
        generatedAt,
      })
      .onConflictDoUpdate({
        target: [
          candidateJobAssessments.organizationId,
          candidateJobAssessments.jobId,
          candidateJobAssessments.personId,
        ],
        set: {
          payload,
          inputDigest: input.inputDigest,
          generatedAt,
        },
      })
      .returning(selection);
    if (row === undefined) throw new Error("candidate job assessment missing after upsert");
    return toEntry(row);
  });
}

/**
 * A person can see jobs from any employer (ADR-0070). Join on the job's organization
 * to complete the unique key. Otherwise two organizations could have rows for the same
 * person and job, so the limit could select either. Return null for a missing job or
 * assessment so the decision can still be shown without fabricated evidence.
 */
export async function getCandidateJobAssessment(
  db: AnyDb | Transaction,
  input: GetCandidateJobAssessmentInput,
): Promise<CandidateJobAssessment | null> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.jobId)) return null;
  const [row] = await db
    .select(selection)
    .from(candidateJobAssessments)
    .innerJoin(
      jobs,
      and(
        eq(jobs.id, candidateJobAssessments.jobId),
        eq(jobs.organizationId, candidateJobAssessments.organizationId),
      ),
    )
    .where(
      and(
        eq(candidateJobAssessments.personId, input.personId),
        eq(candidateJobAssessments.jobId, input.jobId),
      ),
    )
    .limit(1);
  return row === undefined ? null : toEntry(row);
}

/**
 * Whether ANY assessment row exists for this person, across every
 * organization — the "first assessment ever" predicate of the
 * onboarding→first-assessment latency record (ADR-0199). Read ONCE per
 * running onboarded person, BEFORE the pass writes anything: the upsert
 * cannot distinguish insert from update, and a check after the write would
 * see the row it is asking about. A garbage id answers `false` (no
 * existence oracle needed — the caller never writes on this answer alone).
 */
export async function personHasCandidateJobAssessment(
  db: AnyDb | Transaction,
  personId: string,
): Promise<boolean> {
  if (!UUID_PATTERN.test(personId)) return false;
  const [row] = await db
    .select({ id: candidateJobAssessments.id })
    .from(candidateJobAssessments)
    .where(eq(candidateJobAssessments.personId, personId))
    .limit(1);
  return row !== undefined;
}

/** Every assessment the agent holds for one person, newest generation first (the ask rules' material). */
export async function listCandidateJobAssessmentsForPerson(
  db: AnyDb | Transaction,
  viewer: PersonRecordViewer,
  input: { personId: string; limit?: number },
): Promise<CandidateJobAssessment[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  const rows = await db
    .select(selection)
    .from(candidateJobAssessments)
    .where(
      and(
        personRecordOrganizationCondition(viewer, candidateJobAssessments.organizationId),
        eq(candidateJobAssessments.personId, input.personId),
      ),
    )
    .orderBy(desc(candidateJobAssessments.generatedAt), desc(candidateJobAssessments.id))
    .limit(input.limit ?? 100);
  return rows.map(toEntry);
}

/** One pair the person's fill-in suggestions can come from: the job and the organization that owns it. */
export interface FactSourceAssessmentPair {
  organizationId: string;
  jobId: string;
}

/**
 * The person's assessment rows a "fill in your profile" suggestion can come FROM,
 * longest-waiting first: a row that recorded a posting's unanswered requirement, or one of the two empty
 * slots the suggestion engine serves ({@link SUGGESTED_ASSESSMENT_GAP_KINDS}). The assessing pass reads
 * these pairs BEFORE its oldest-first walk, so the posting that asked for a fact is re-read in the first
 * pass after the person wrote it, not whenever the stride reaches it.
 *
 * Deliberately WIDER than "the fact was just answered": the pass's digest short-circuit decides whether a
 * pair is re-read at all, and a re-read row drops its settled records, so the set shrinks by itself.
 *
 * Organization-free — the person belongs to no organization (ADR-0070) — and the owning organization comes
 * from the JOB, the {@link getCandidateJobAssessment} correlation: `(person, job)` alone is not the table's
 * unique. Ids only: no payload, no posting text. A garbage id reads empty (no existence oracle).
 */
export async function listFactSourceAssessmentPairsForPerson(
  db: AnyDb | Transaction,
  input: { personId: string; limit: number },
): Promise<FactSourceAssessmentPair[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  const payload = candidateJobAssessments.payload;
  return await db
    .select({
      organizationId: candidateJobAssessments.organizationId,
      jobId: candidateJobAssessments.jobId,
    })
    .from(candidateJobAssessments)
    .innerJoin(
      jobs,
      and(
        eq(jobs.id, candidateJobAssessments.jobId),
        eq(jobs.organizationId, candidateJobAssessments.organizationId),
      ),
    )
    .where(
      and(
        eq(candidateJobAssessments.personId, input.personId),
        or(
          // At least one requirement record. Array containment: the right-hand array's one element must be
          // contained in some element of `unanswered`. Legacy rows carry no `unanswered` key at all
          // (NULL @> … is NULL, which the OR reads as false), and a stored record of a retired kind never matches.
          sql`(${payload} -> 'unanswered') @> '[{"kind":"requirement"}]'::jsonb`,
          sql`(${payload} -> 'gaps') ?| ${sql.param([...SUGGESTED_ASSESSMENT_GAP_KINDS])}::text[]`,
        ),
      ),
    )
    .orderBy(asc(candidateJobAssessments.generatedAt), asc(candidateJobAssessments.id))
    .limit(input.limit);
}
