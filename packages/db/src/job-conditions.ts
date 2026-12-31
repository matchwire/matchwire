import {
  type DisclosureContext,
  JOB_CONDITION_ROWS_MAX,
  type JobConditionCompileResult,
  type JobConditionRule,
  jobConditionCompileResultSchema,
  jobConditionTextSchema,
  type ProhibitedTextHit,
  scanProhibitedText,
  splitPrivateConditionInput,
} from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { type JobPostingViewer, jobStaffVisibilitySql } from "./job-visibility";
import { type JobCondition, jobConditions, jobs } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The job-conditions choke point (ADR-0101/ADR-0167): the ONLY module that touches
 * `job_conditions`. Organization-owned, one row per condition per job — the employer-side mirror of the
 * candidate's private-conditions choke, with the same write discipline: a row EXISTS only classified.
 * `addJobConditions` runs the deterministic prohibited-criteria lint and then the injected classify seam
 * (the module itself is LLM-free) over every fragment FIRST, refuses the whole save when any fragment
 * fails or lands `protected`, and only then writes rows in one transaction — no partial saves and no
 * unclassified middle state. That is the ADR-0146 gate, and EVERY writer of a row's text passes it:
 * `restoreJobConditionRow` re-inserts a caller-supplied snapshot without re-classifying, but runs the
 * same deterministic lint over the snapshot's text, so the module as a whole says "a stored
 * row's text has passed the lexicon" for add and undo alike — see that function for the residue.
 *
 * The disclosure rule is structural, not procedural: the rows live outside `jobs.posting`, enqueue no
 * reindex, and no candidate-facing projection reaches them. Every staff verb composes the ONE staff
 * visibility predicate `jobStaffVisibilitySql` (ADR-0149) with the organization axis, so an invisible job
 * (nonexistent, cross-organization, assignee-only for a non-assignee, garbage id) is ONE indistinguishable
 * `job_not_found` — no existence oracle. A draft (unpublished) job is writable like its posting fields.
 * For the staff comparison, `loadJobConditionRowViews` calls `listJobConditionRows` with the
 * organization and staff viewer. The loader returns null when the job is hidden. For a visible job,
 * `jobConditionRowViews` keeps the original text in display order and marks rows without an
 * automatic rule as not automated. It marks disabled automatic rules as paused. For each enabled
 * automatic rule, `judgeJobConditionRule` distinguishes a hit, a miss and an unknown result.
 *
 * When matching people to a published job, the engine uses `jobConditionRejectSql`
 * (`match-eligibility.ts`) regardless of staff assignments. Only a definite hit on an enabled
 * automatic rejection rule excludes the pair on these grounds.
 */

/** Why a job-conditions verb refused. Refusals write NOTHING. */
export type JobConditionsRefusalReason =
  /** The job is invisible to this viewer (nonexistent, other organization, assignee-only, garbage id). */
  | "job_not_found"
  /** The input split to zero condition sentences. */
  | "empty_input"
  /** A fragment exceeds the row-text ceiling. */
  | "text_too_long"
  /** The save would exceed `JOB_CONDITION_ROWS_MAX` rows. */
  | "rows_limit"
  /**
   * A fragment (or a restore snapshot's text) names a protected attribute — the lexicon matched, or
   * the classifier answered `protected`.
   */
  | "prohibited_criteria"
  /** The classify seam failed for at least one fragment — nothing was saved; retry is safe. */
  | "classification_failed"
  /** No such row for this job. */
  | "row_not_found"
  /** The switch exists only on `auto` rows. */
  | "not_auto_row"
  /** A restore snapshot violates the row contract (text ceiling or auto⇔rule coherence). */
  | "invalid_snapshot";

/** Stable, non-leaky refusal safe to surface verbatim. */
export class JobConditionsRefusedError extends Error {
  override name = "JobConditionsRefusedError";
  constructor(
    readonly reason: JobConditionsRefusalReason,
    message: string,
    /** The lexicon hits behind a `prohibited_criteria` refusal (empty when the classifier decided). */
    readonly hits: readonly ProhibitedTextHit[] = [],
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<JobConditionsRefusalReason, string> = {
  job_not_found: "no such job in this organization",
  empty_input: "no condition sentences in the input",
  text_too_long: "a condition exceeds the length ceiling",
  rows_limit: `at most ${JOB_CONDITION_ROWS_MAX} conditions can be kept`,
  prohibited_criteria: "a condition relies on a protected attribute — nothing was saved",
  classification_failed: "the condition could not be classified — nothing was saved; try again",
  row_not_found: "no such condition",
  not_auto_row: "only automatically processed conditions have a switch",
  invalid_snapshot: "the restore snapshot violates the row contract",
};

function refuse(
  reason: JobConditionsRefusalReason,
  hits: readonly ProhibitedTextHit[] = [],
): never {
  throw new JobConditionsRefusedError(reason, REFUSAL_MESSAGES[reason], hits);
}

/** The staff viewer every staff verb takes — the engine arm is not a caller of these verbs. */
export type JobConditionsStaffViewer = Extract<JobPostingViewer, { side: "staff" }>;

/** The classify seam the add verb runs — `@matchwire/agent`'s `classifyJobCondition`, injected. */
export type ClassifyJobConditionSeam = (text: string) => Promise<JobConditionCompileResult | null>;

/**
 * Visibility gate that doubles as the save serializer: the jobs row is read `FOR UPDATE` when `lock` is
 * set (the posting choke's stance), so concurrent saves for one job queue up and the count-compare-insert
 * never races. Composes the organization axis AND the staff predicate; every miss is `job_not_found`.
 */
async function requireVisibleJob(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobConditionsStaffViewer,
  jobId: string,
  lock: boolean,
): Promise<void> {
  if (!UUID_PATTERN.test(jobId)) refuse("job_not_found");
  const query = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.organizationId, context.organizationId),
        jobStaffVisibilitySql(viewer),
      ),
    )
    .limit(1);
  const [job] = lock ? await query.for("update") : await query;
  if (job === undefined) refuse("job_not_found");
}

function requireVisibleJobForRead(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobConditionsStaffViewer,
  jobId: string,
): Promise<void> {
  return requireVisibleJob(db, context, viewer, jobId, false);
}

function requireVisibleJobForUpdate(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobConditionsStaffViewer,
  jobId: string,
): Promise<void> {
  return requireVisibleJob(db, context, viewer, jobId, true);
}

async function rowsOf(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
): Promise<JobCondition[]> {
  return await db
    .select()
    .from(jobConditions)
    .where(
      and(eq(jobConditions.jobId, jobId), eq(jobConditions.organizationId, context.organizationId)),
    )
    .orderBy(asc(jobConditions.position), asc(jobConditions.id));
}

/** The job's condition rows in display order — a staff read, gated. */
export async function listJobConditionRows(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobConditionsStaffViewer,
  jobId: string,
): Promise<JobCondition[]> {
  await requireVisibleJobForRead(db, context, viewer, jobId);
  return await rowsOf(db, context, jobId);
}

/**
 * Return the non-null rules from enabled `auto` rows in display order. The query selects rows
 * by job ID alone and checks neither publication nor staff visibility. For a staff comparison,
 * use `listJobConditionRows` to check access and include each condition's original text.
 */
export async function enabledJobConditionRules(
  db: AnyDb,
  jobId: string,
): Promise<JobConditionRule[]> {
  if (!UUID_PATTERN.test(jobId)) return [];
  const rows = await db
    .select()
    .from(jobConditions)
    .where(eq(jobConditions.jobId, jobId))
    .orderBy(asc(jobConditions.position), asc(jobConditions.id));
  return rows.flatMap((row) =>
    row.classification === "auto" && row.enabled && row.rule !== null ? [row.rule] : [],
  );
}

/**
 * Add conditions from ONE raw input (split at Japanese full stops (`。`) and newlines into one row per sentence — the UI and MCP share
 * this path). Discipline, in order: split → text ceiling → row ceiling (BEFORE any LLM spend) → the
 * deterministic prohibited-criteria lint (ADR-0146, before the LLM) → every fragment classified in
 * parallel through the injected seam, OUTSIDE the transaction → a single failure, or a `protected`
 * answer, refuses the whole save → one transaction re-locks the job, re-checks the ceiling and appends
 * the rows (`enabled: true` — a staff-added row starts live).
 */
export async function addJobConditions(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobConditionsStaffViewer,
  jobId: string,
  rawInput: string,
  deps: { classify: ClassifyJobConditionSeam },
): Promise<JobCondition[]> {
  const fragments = splitPrivateConditionInput(rawInput);
  if (fragments.length === 0) refuse("empty_input");
  const texts = fragments.map((fragment) => {
    const parsed = jobConditionTextSchema.safeParse(fragment);
    if (!parsed.success) refuse("text_too_long");
    return parsed.data;
  });
  await requireVisibleJobForRead(db, context, viewer, jobId);
  const preCount = (await rowsOf(db, context, jobId)).length;
  if (preCount + texts.length > JOB_CONDITION_ROWS_MAX) refuse("rows_limit");
  const hits = texts.flatMap((text) => scanProhibitedText(text));
  if (hits.length > 0) refuse("prohibited_criteria", hits);
  // The LLM calls stay OUTSIDE the transaction (seconds-long holds starve the row lock); the ceiling is
  // re-checked inside, so the worst case of a lost race is a refused save, never an over-limit.
  const results = await Promise.all(texts.map((text) => deps.classify(text)));
  const compiled = texts.map((text, index) => {
    const result = results[index];
    if (result === undefined || result === null) refuse("classification_failed");
    if (result.classification === "protected") refuse("prohibited_criteria");
    return { text, result };
  });
  return await withTransaction(db, async (tx) => {
    await requireVisibleJobForUpdate(tx, context, viewer, jobId);
    const existing = await rowsOf(tx, context, jobId);
    if (existing.length + compiled.length > JOB_CONDITION_ROWS_MAX) refuse("rows_limit");
    let position = existing.reduce((max, row) => Math.max(max, row.position), -1) + 1;
    const inserted: JobCondition[] = [];
    for (const { text, result } of compiled) {
      const [row] = await tx
        .insert(jobConditions)
        .values({
          organizationId: context.organizationId,
          jobId,
          text,
          position: position++,
          classification: result.classification,
          enabled: true,
          rule: result.rule,
        })
        .returning();
      if (row !== undefined) inserted.push(row);
    }
    return inserted;
  });
}

/** The classified snapshot the delete-undo path restores — no LLM re-run, byte-identical row content. */
export type JobConditionSnapshot = Pick<
  JobCondition,
  "text" | "position" | "classification" | "enabled" | "rule"
>;

/** Delete one row and return its snapshot (the undo toast's restore payload). A missing row refuses. */
export async function deleteJobConditionRow(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobConditionsStaffViewer,
  jobId: string,
  rowId: string,
): Promise<JobConditionSnapshot> {
  return await withTransaction(db, async (tx) => {
    await requireVisibleJobForRead(tx, context, viewer, jobId);
    if (!UUID_PATTERN.test(rowId)) refuse("row_not_found");
    const [deleted] = await tx
      .delete(jobConditions)
      .where(
        and(
          eq(jobConditions.id, rowId),
          eq(jobConditions.jobId, jobId),
          eq(jobConditions.organizationId, context.organizationId),
        ),
      )
      .returning();
    if (deleted === undefined) refuse("row_not_found");
    const { text, position, classification, enabled, rule } = deleted;
    return { text, position, classification, enabled, rule };
  });
}

/**
 * Re-insert a deleted row from its snapshot (undo) — validated against the row contract but never
 * re-classified: the snapshot IS the classification.
 *
 * The gate: after the shape checks (text ceiling, auto⇔rule coherence, a `protected`
 * classification refused outright) and BEFORE the transaction, the snapshot's TEXT goes through the same
 * deterministic prohibited-criteria lint (`scanProhibitedText`, ADR-0146) that `addJobConditions` runs
 * before the classifier, so a caller that fabricates a snapshot — rather than handing back one
 * `deleteJobConditionRow` returned — cannot store a lexicon sentence under a non-`protected`
 * classification. The lint runs BEFORE the visibility read (it needs no row), so an invisible job
 * handed a lexicon sentence answers `prohibited_criteria` rather than `job_not_found` — not an existence
 * oracle, since that answer does not depend on the job; `addJobConditions` reads visibility first only
 * because its row-ceiling check needs the rows. Residue, by design: the classifier is not re-run, so a paraphrase the lexicon misses
 * and only the classifier would call `protected` can ride a forged snapshot; the web undo surface
 * (the split-off screen issue) may sign its snapshots to close that door at its own trust boundary.
 */
export async function restoreJobConditionRow(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobConditionsStaffViewer,
  jobId: string,
  snapshot: JobConditionSnapshot,
): Promise<JobCondition> {
  if (!jobConditionTextSchema.safeParse(snapshot.text).success) refuse("invalid_snapshot");
  const coherent = jobConditionCompileResultSchema.safeParse({
    classification: snapshot.classification,
    rule: snapshot.rule,
  });
  if (!coherent.success || snapshot.classification === "protected") refuse("invalid_snapshot");
  const hits = scanProhibitedText(snapshot.text);
  if (hits.length > 0) refuse("prohibited_criteria", hits);
  return await withTransaction(db, async (tx) => {
    await requireVisibleJobForUpdate(tx, context, viewer, jobId);
    const existing = await rowsOf(tx, context, jobId);
    if (existing.length + 1 > JOB_CONDITION_ROWS_MAX) refuse("rows_limit");
    const [row] = await tx
      .insert(jobConditions)
      .values({
        organizationId: context.organizationId,
        jobId,
        text: snapshot.text,
        position: snapshot.position,
        classification: snapshot.classification,
        enabled: snapshot.enabled,
        rule: snapshot.rule,
      })
      .returning();
    if (row === undefined) throw new Error("job-condition restore inserted no row");
    return row;
  });
}

/**
 * Flip one `auto` row's switch. OFF pauses the rule (kept, not executed); the row itself never moves. A
 * non-`auto` row refuses — the switch does not exist there, in the UI or here.
 */
export async function setJobConditionRowEnabled(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobConditionsStaffViewer,
  jobId: string,
  rowId: string,
  enabled: boolean,
): Promise<JobCondition> {
  return await withTransaction(db, async (tx) => {
    await requireVisibleJobForRead(tx, context, viewer, jobId);
    if (!UUID_PATTERN.test(rowId)) refuse("row_not_found");
    const row = await lockedRow(tx, context, jobId, rowId);
    if (row.classification !== "auto") refuse("not_auto_row");
    const [updated] = await tx
      .update(jobConditions)
      .set({ enabled, updatedAt: new Date() })
      .where(eq(jobConditions.id, rowId))
      .returning();
    if (updated === undefined) throw new Error("job-condition toggle updated no row");
    return updated;
  });
}

async function lockedRow(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  rowId: string,
): Promise<JobCondition> {
  const [row] = await tx
    .select()
    .from(jobConditions)
    .where(
      and(
        eq(jobConditions.id, rowId),
        eq(jobConditions.jobId, jobId),
        eq(jobConditions.organizationId, context.organizationId),
      ),
    )
    .limit(1)
    .for("update");
  if (row === undefined) refuse("row_not_found");
  return row;
}
