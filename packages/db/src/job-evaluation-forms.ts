import {
  type DisclosureContext,
  EVALUATION_ASPECTS_MAX,
  type EvaluationAspectStage,
  evaluationAspectStageSchema,
  type JobEvalAspect,
  jobEvalAspectSchema,
  type JobEvaluationForm,
  jobEvaluationFormSchema,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { jobStaffVisibilitySql } from "./job-visibility";
import { jobEvaluationForms, jobs } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * An aspect's address is its lane and array position. Capture the text with recorded
 * answers because reordering changes that address. Settings reads and edits require
 * staff visibility. An explicit evaluation request grants access to its aspects even to
 * an unassigned evaluator. Return the same job-not-found refusal for missing, foreign
 * and restricted jobs. Lock the job before editing so concurrent writes cannot exceed a
 * lane's limit or remove an unseen aspect. Revalidate the whole form on both paths
 * (ADR-0149).
 */

export type JobEvaluationFormRefusalReason =
  /** The job is not visible to the actor in this organization. */
  | "job_not_found"
  /** The same label (after trim) is already on this LANE — the other lane may hold it. */
  | "aspect_duplicate"
  /** The lane already holds `EVALUATION_ASPECTS_MAX` aspects. */
  | "aspects_full"
  /** The lane index (or move endpoint) names no aspect on the lane. */
  | "aspect_not_found";

const REFUSAL_MESSAGES: Record<JobEvaluationFormRefusalReason, string> = {
  job_not_found: "no such job in this organization",
  aspect_duplicate: "that aspect is already on the form",
  aspects_full: `the form already holds ${EVALUATION_ASPECTS_MAX} aspects`,
  aspect_not_found: "no such aspect on the form",
};

/** Stable, non-leaky refusal — safe to surface verbatim. Zero writes. */
export class JobEvaluationFormRefusedError extends Error {
  override name = "JobEvaluationFormRefusedError";
  constructor(readonly reason: JobEvaluationFormRefusalReason) {
    super(REFUSAL_MESSAGES[reason]);
  }
}

function refuse(reason: JobEvaluationFormRefusalReason): never {
  throw new JobEvaluationFormRefusedError(reason);
}

/** The acting staff member — the visibility axis of every access. */
export interface JobEvaluationFormActor {
  personId: string | null;
}

const EMPTY_FORM: JobEvaluationForm = { doc: [], interview: [] };

async function requireVisibleJob(
  tx: Transaction,
  context: DisclosureContext,
  actor: JobEvaluationFormActor,
  jobId: string,
  lock: boolean,
): Promise<void> {
  if (!UUID_PATTERN.test(jobId)) refuse("job_not_found");
  const query = tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.organizationId, context.organizationId),
        jobStaffVisibilitySql(actor),
      ),
    )
    .limit(1);
  const [job] = lock ? await query.for("update") : await query;
  if (job === undefined) refuse("job_not_found");
}

async function readForm(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<JobEvaluationForm> {
  const [row] = await tx
    .select({ aspects: jobEvaluationForms.aspects })
    .from(jobEvaluationForms)
    .where(
      and(
        eq(jobEvaluationForms.jobId, jobId),
        eq(jobEvaluationForms.organizationId, context.organizationId),
      ),
    )
    .limit(1);
  return row === undefined ? EMPTY_FORM : jobEvaluationFormSchema.parse(row.aspects);
}

async function writeForm(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  form: JobEvaluationForm,
): Promise<JobEvaluationForm> {
  const parsed = jobEvaluationFormSchema.parse(form);
  await tx
    .insert(jobEvaluationForms)
    .values({ jobId, organizationId: context.organizationId, aspects: parsed })
    .onConflictDoUpdate({
      target: jobEvaluationForms.jobId,
      set: { aspects: parsed },
    });
  return parsed;
}

function lane(form: JobEvaluationForm, stage: EvaluationAspectStage): JobEvalAspect[] {
  return form[stage];
}

function requireIndex(aspects: readonly JobEvalAspect[], index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= aspects.length) refuse("aspect_not_found");
}

/**
 * Read the job's evaluation form — both lanes. An absent row is the empty
 * form; an invisible job refuses `job_not_found` (the same answer as every
 * other access, so a reader cannot probe existence through the empty form).
 */
export async function getJobEvaluationForm(
  db: AnyDb,
  context: DisclosureContext,
  actor: JobEvaluationFormActor,
  jobId: string,
): Promise<JobEvaluationForm> {
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, actor, jobId, false);
    return await readForm(tx, context, jobId);
  });
}

/**
 * The typed aspects a REQUEST's evaluation page asks about — the named
 * lane's aspects in lane order (the doc lane for manual requests, the
 * interview lane for workflow-filed ones; the request's origin derives the
 * stage at the caller). Org-scoped, with NO staff-visibility predicate
 * (ADR-0149 explicit_invitation): the caller holds a request it is allowed
 * to see, and requesting an evaluation IS the disclosure act, so an
 * evaluator who is no assignee of a confidential job still gets the job's
 * aspects. Never a settings-tab read (that one composes the actor's
 * visibility above). An absent row is the empty form.
 */
export async function aspectsForEvaluationRequest(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
  stage: EvaluationAspectStage,
): Promise<JobEvalAspect[]> {
  const lane = evaluationAspectStageSchema.parse(stage);
  if (!UUID_PATTERN.test(jobId)) return [];
  return await withTransaction(db, async (tx) => (await readForm(tx, context, jobId))[lane]);
}

/**
 * Append one aspect to a lane's end. Refusal order: `job_not_found`,
 * `aspect_duplicate` (same trimmed label ON THIS LANE — the other lane may
 * ask the same question), `aspects_full` — every refusal writes NOTHING. A
 * malformed aspect or stage is a ZodError from the contract, before any
 * read.
 */
export async function addEvaluationAspect(
  db: AnyDb,
  context: DisclosureContext,
  actor: JobEvaluationFormActor,
  input: { jobId: string; stage: EvaluationAspectStage; aspect: JobEvalAspect },
): Promise<JobEvaluationForm> {
  const stage = evaluationAspectStageSchema.parse(input.stage);
  const aspect = jobEvalAspectSchema.parse(input.aspect);
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, actor, input.jobId, true);
    const form = await readForm(tx, context, input.jobId);
    const aspects = lane(form, stage);
    if (aspects.some((existing) => existing.label === aspect.label)) refuse("aspect_duplicate");
    if (aspects.length >= EVALUATION_ASPECTS_MAX) refuse("aspects_full");
    return await writeForm(tx, context, input.jobId, {
      ...form,
      [stage]: [...aspects, aspect],
    });
  });
}

/**
 * Replace the aspect at a lane index. Refusal order: `job_not_found`,
 * `aspect_not_found` (index outside the lane), `aspect_duplicate` (the new
 * label collides with a DIFFERENT row of the lane — keeping or reusing the
 * addressed row's own label is no collision).
 */
export async function updateEvaluationAspect(
  db: AnyDb,
  context: DisclosureContext,
  actor: JobEvaluationFormActor,
  input: { jobId: string; stage: EvaluationAspectStage; index: number; aspect: JobEvalAspect },
): Promise<JobEvaluationForm> {
  const stage = evaluationAspectStageSchema.parse(input.stage);
  const aspect = jobEvalAspectSchema.parse(input.aspect);
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, actor, input.jobId, true);
    const form = await readForm(tx, context, input.jobId);
    const aspects = lane(form, stage);
    requireIndex(aspects, input.index);
    if (aspects.some((existing, at) => at !== input.index && existing.label === aspect.label)) {
      refuse("aspect_duplicate");
    }
    return await writeForm(tx, context, input.jobId, {
      ...form,
      [stage]: aspects.map((existing, at) => (at === input.index ? aspect : existing)),
    });
  });
}

/**
 * Remove the aspect at a lane index. Refusal order: `job_not_found`,
 * `aspect_not_found`. Undo is the client adding the same aspect back — the
 * choke has no undo concept. Removal never reaches saved evaluations —
 * those hold the aspect text as a snapshot.
 */
export async function removeEvaluationAspect(
  db: AnyDb,
  context: DisclosureContext,
  actor: JobEvaluationFormActor,
  input: { jobId: string; stage: EvaluationAspectStage; index: number },
): Promise<JobEvaluationForm> {
  const stage = evaluationAspectStageSchema.parse(input.stage);
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, actor, input.jobId, true);
    const form = await readForm(tx, context, input.jobId);
    const aspects = lane(form, stage);
    requireIndex(aspects, input.index);
    return await writeForm(tx, context, input.jobId, {
      ...form,
      [stage]: aspects.filter((_aspect, at) => at !== input.index),
    });
  });
}

/**
 * Move the aspect at `from` to sit at `to` within its lane (splice
 * semantics — the rows between shift by one). Refusal order:
 * `job_not_found`, `aspect_not_found` (either endpoint outside the lane).
 * `from === to` is a valid no-op write.
 */
export async function moveEvaluationAspect(
  db: AnyDb,
  context: DisclosureContext,
  actor: JobEvaluationFormActor,
  input: { jobId: string; stage: EvaluationAspectStage; from: number; to: number },
): Promise<JobEvaluationForm> {
  const stage = evaluationAspectStageSchema.parse(input.stage);
  return await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, actor, input.jobId, true);
    const form = await readForm(tx, context, input.jobId);
    const aspects = lane(form, stage);
    requireIndex(aspects, input.from);
    requireIndex(aspects, input.to);
    const reordered = [...aspects];
    const [moved] = reordered.splice(input.from, 1);
    reordered.splice(input.to, 0, moved as JobEvalAspect);
    return await writeForm(tx, context, input.jobId, { ...form, [stage]: reordered });
  });
}
