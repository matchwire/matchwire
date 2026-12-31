import { UUID_PATTERN } from "./ids";
import { findPerson } from "./person-lookup";
import { isPersonSurfacedToStaff } from "./surfaced-person";
import {
  type CandidateEvaluation,
  candidateEvaluationSchema,
  type DisclosureContext,
  EVALUATION_COMMENT_MAX_LENGTH,
  type EvaluationGrade,
  evaluationGradeSchema,
} from "@matchwire/schema";
import { and, eq, inArray } from "drizzle-orm";
import { type CandidateEvaluationRow, candidateEvaluations } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * These functions are the only writers of `candidate_evaluations`. Transport tiers never touch the table
 * directly. The evaluation is MUTABLE, ERASABLE, organization-shared working state (one row per person) on ONE
 * grade axis (S/A/B, nullable) plus ONE short note (`note`); no capture row accompanies a grade change — the
 * evaluation is working state the way `talent_pools` is, never a fact-of-record. Evaluation writes are
 * structurally private: NO notification, NO interest, NO impression can result. Every refusal is typed and writes NOTHING; nonexistent, cross-organization, erased, and
 * garbage ids are ONE indistinguishable refusal (no existence oracle), and so is
 * a person who never surfaced to the organization through a job the acting
 * staff member can see (`isPersonSurfacedToStaff`, ADR-0067 rule 3, ADR-0149).
 */

/** Why an evaluation operation was refused. Refusals write NOTHING. */
export type EvaluationRefusalReason =
  /**
   * The person does not exist, or never surfaced to the organization through
   * a job the acting staff member can see (cross-organization, erased,
   * unsurfaced, and garbage ids are indistinguishable).
   */
  | "person_not_found"
  /**
   * A changed comment exceeds {@link EVALUATION_COMMENT_MAX_LENGTH}.
   * Resending the stored value verbatim — however long (legacy memos and the
   * migration's label folds go up to 2000) — is never refused, so a grade
   * edit on such a row can always round-trip the form.
   */
  | "note_too_long";

const REFUSAL_MESSAGES: Record<EvaluationRefusalReason, string> = {
  person_not_found: "no such person in this organization",
  note_too_long: "a changed note must be at most 300 characters",
};

/** Stable, non-leaky refusal — safe to surface verbatim. */
export class EvaluationRefusedError extends Error {
  override name = "EvaluationRefusedError";
  constructor(readonly reason: EvaluationRefusalReason) {
    super(REFUSAL_MESSAGES[reason]);
  }
}

function refuse(reason: EvaluationRefusalReason): never {
  throw new EvaluationRefusedError(reason);
}

/**
 * The person, when they surfaced to the organization through a job the
 * viewer can see (match card, stamped exposure, their own interest, or the
 * organization's proposal of such a job — `isPersonSurfacedToStaff`), or ONE
 * indistinguishable `person_not_found`: a person met only on an assignee-only
 * job the viewer cannot see answers exactly like an id that names no one.
 */
async function requirePerson(
  tx: Transaction,
  context: DisclosureContext,
  viewer: { personId: string | null },
  personId: string,
): Promise<{ id: string; subjectToken: string }> {
  const person = (await findPerson(tx, personId)) ?? refuse("person_not_found");
  if (!(await isPersonSurfacedToStaff(tx, context, viewer, person.id))) {
    refuse("person_not_found");
  }
  return person;
}

/** Fold a row into the shared working-state contract. */
function evaluationOf(row: CandidateEvaluationRow): CandidateEvaluation {
  return candidateEvaluationSchema.parse({
    grade: row.grade ?? null,
    note: row.note,
    updatedAt: row.updatedAt.toISOString(),
  });
}

export interface SaveCandidateEvaluationInput {
  personId: string;
  /** Omitted = unchanged; `null` clears the grade. */
  grade?: EvaluationGrade | null;
  /**
   * Omitted = unchanged; present = REPLACES the comment. A value that
   * DIFFERS from the stored one is capped at
   * {@link EVALUATION_COMMENT_MAX_LENGTH} (`note_too_long`); the stored
   * value resent verbatim is accepted at any length ≤ the read contract.
   */
  note?: string;
}

/**
 * Create or merge the organization-level evaluation of one candidate. Merge
 * semantics match `saveIntent`: an
 * omitted field is unchanged; `grade: null` clears; `note` replaces whole.
 * Upserts the `(organization, person)` row — concurrent first saves collapse
 * onto ONE row (`ON CONFLICT DO NOTHING` + re-read, the membership-insert
 * pattern). The row is read `FOR UPDATE`, so an omitted field keeps the
 * latest committed value: a grade-only save and a note-only save arriving
 * together are both stored, and the same field saved twice keeps the later
 * lock holder's value. The note limit and the same-values check run against
 * that locked row. A same-values save over an existing row writes NOTHING.
 * With no row yet, every accepted save creates one — even with no grade and no note,
 * which stores the ungraded, empty-note evaluation: the room's save without a grade
 * (D-221) stands on that, and `get_candidate_evaluation` then reads
 * `evaluated: true`. Publishes NO notifications, records NO interests,
 * records NO impressions. A malformed grade, or a note past the 2000-char
 * read ceiling, throws a `ZodError` (a caller bug — both boundaries validate
 * first); the user-facing refusals are `person_not_found` and
 * `note_too_long` (a CHANGED note over 300 chars) — both zero-write.
 */
export async function saveCandidateEvaluation(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  input: SaveCandidateEvaluationInput,
): Promise<CandidateEvaluation> {
  const grade =
    input.grade === undefined || input.grade === null
      ? input.grade
      : evaluationGradeSchema.parse(input.grade);
  const note =
    input.note === undefined ? undefined : candidateEvaluationSchema.shape.note.parse(input.note);
  return await withTransaction(db, async (tx) => {
    const person = await requirePerson(tx, context, viewer, input.personId);
    let current = await evaluationRowOf(tx, context, person.id, "update");
    if (current === undefined) {
      const [inserted] = await tx
        .insert(candidateEvaluations)
        .values({ organizationId: context.organizationId, personId: person.id })
        .onConflictDoNothing()
        .returning();
      current = inserted ?? (await evaluationRowOf(tx, context, person.id, "update"));
      if (current === undefined) {
        throw new Error("evaluation neither inserted nor found");
      }
    }
    // The 300-character write limit applies only to a changed note;
    // resending the stored value (legacy memo / label fold, up to 2000)
    // must never block a grade edit. Refusing here rolls back the whole
    // transaction, so the create-path upsert above writes nothing.
    if (
      note !== undefined &&
      note !== current.note &&
      note.length > EVALUATION_COMMENT_MAX_LENGTH
    ) {
      refuse("note_too_long");
    }
    const next = {
      grade: grade === undefined ? (current.grade ?? null) : grade,
      note: note ?? current.note,
    };
    const changed = next.grade !== (current.grade ?? null) || next.note !== current.note;
    if (!changed) return evaluationOf(current);
    const [updated] = await tx
      .update(candidateEvaluations)
      .set({ ...next, updatedAt: new Date() })
      .where(
        and(
          eq(candidateEvaluations.id, current.id),
          eq(candidateEvaluations.organizationId, context.organizationId),
        ),
      )
      .returning();
    if (updated === undefined) {
      throw new Error("evaluation update returned no row");
    }
    return evaluationOf(updated);
  });
}

/**
 * The organization's evaluation row for one person. `lock: "update"` takes
 * the row lock (the writer's read — it waits for a save in flight and then
 * sees what that save committed); reads take none.
 */
async function evaluationRowOf(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
  lock?: "update",
): Promise<CandidateEvaluationRow | undefined> {
  const query = tx
    .select()
    .from(candidateEvaluations)
    .where(
      and(
        eq(candidateEvaluations.organizationId, context.organizationId),
        eq(candidateEvaluations.personId, personId),
      ),
    )
    .limit(1);
  const [row] = await (lock === undefined ? query : query.for(lock));
  return row;
}

/**
 * The evaluation of one candidate, or `undefined` when never
 * evaluated. Refusal: `person_not_found` (no oracle) — also for a person who
 * never surfaced to the viewer, even when the organization's row exists.
 */
export async function getCandidateEvaluation(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  personId: string,
): Promise<CandidateEvaluation | undefined> {
  return await withTransaction(db, async (tx) => {
    const person = await requirePerson(tx, context, viewer, personId);
    const row = await evaluationRowOf(tx, context, person.id);
    return row === undefined ? undefined : evaluationOf(row);
  });
}

/**
 * Bulk badge lookup: evaluation state per person id for cards.
 * An absent id = no evaluation; unknown/garbage/cross-organization ids are simply
 * absent — no refusal, no existence oracle.
 */
export async function evaluationStatesFor(
  db: AnyDb,
  context: DisclosureContext,
  personIds: string[],
): Promise<Map<string, CandidateEvaluation>> {
  const ids = personIds.filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0) return new Map();
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select()
      .from(candidateEvaluations)
      .where(
        and(
          eq(candidateEvaluations.organizationId, context.organizationId),
          inArray(candidateEvaluations.personId, ids),
        ),
      );
    return new Map(rows.map((row) => [row.personId, evaluationOf(row)]));
  });
}
