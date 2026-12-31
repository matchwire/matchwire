import { createHash } from "node:crypto";
import {
  PRIVATE_CONDITION_ROWS_MAX,
  type PrivateConditionCompileResult,
  type PrivateConditionRule,
  privateConditionCompileResultSchema,
  privateConditionTextSchema,
  splitPrivateConditionInput,
} from "@matchwire/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import {
  type CandidatePrivateCondition,
  candidatePrivateConditions,
  conditionCompileResidues,
  persons,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The private-conditions choke point (ADR-0101/ADR-0167): the ONLY module that touches
 * `candidate_private_conditions` and `condition_compile_residues`. Person-global (no organization axis —
 * the rows are the person's own rulebook), one row per condition.
 *
 * The disclosure rule is structural, not procedural: the rows live outside `persons.resume`, so no
 * company-facing projection can reach them; this module's readers are the candidate's own settings surface,
 * the market count on the candidate's own Home and report, and the candidate-agent runs (scan/execute),
 * nothing else.
 *
 * The write discipline is the compile lane's: a row EXISTS only classified. `addPrivateConditions` runs the
 * injected classify seam (the module itself is LLM-free) over every fragment FIRST, refuses the whole save
 * when any fragment fails, and only then writes rows + residues in one transaction — no partial saves, no
 * unclassified middle state. `restorePrivateConditionRow` re-inserts an already-classified snapshot (the
 * delete-undo path) without any LLM call.
 */

/** Why a private-conditions verb refused. Refusals write NOTHING. */
export type PrivateConditionsRefusalReason =
  /** The person does not exist (erased or garbage id — no existence oracle). */
  | "person_not_found"
  /** The input split to zero condition sentences. */
  | "empty_input"
  /** A fragment exceeds the row-text ceiling. */
  | "text_too_long"
  /** The save would exceed `PRIVATE_CONDITION_ROWS_MAX` rows. */
  | "rows_limit"
  /** The classify seam failed for at least one fragment — nothing was saved; retry is safe. */
  | "classification_failed"
  /** No such row for this person. */
  | "row_not_found"
  /** The switch exists only on `auto` rows. */
  | "not_auto_row"
  /** A restore snapshot violates the row contract (text ceiling or auto⇔rule coherence). */
  | "invalid_snapshot";

/** Stable, non-leaky refusal safe to surface verbatim. */
export class PrivateConditionsRefusedError extends Error {
  override name = "PrivateConditionsRefusedError";
  constructor(
    readonly reason: PrivateConditionsRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<PrivateConditionsRefusalReason, string> = {
  person_not_found: "no such person",
  empty_input: "no condition sentences in the input",
  text_too_long: "a condition exceeds the length ceiling",
  rows_limit: `at most ${PRIVATE_CONDITION_ROWS_MAX} conditions can be kept`,
  classification_failed: "the condition could not be classified — nothing was saved; try again",
  row_not_found: "no such condition",
  not_auto_row: "only automatically processed conditions have a switch",
  invalid_snapshot: "the restore snapshot violates the row contract",
};

function refuse(reason: PrivateConditionsRefusalReason): never {
  throw new PrivateConditionsRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

/** The person's condition rows in display order. */
export async function listPrivateConditionRows(
  db: AnyDb,
  personId: string,
): Promise<CandidatePrivateCondition[]> {
  return await db
    .select()
    .from(candidatePrivateConditions)
    .where(eq(candidatePrivateConditions.personId, personId))
    .orderBy(asc(candidatePrivateConditions.position), asc(candidatePrivateConditions.id));
}

/**
 * The person's LIVE rules — `auto` rows with the switch on, in display order. The TS-side rule read (the
 * scan, the publication fan-out and the market count of Home and the report, for `relax`); the
 * eligibility seam reads the same liveness (`auto` ∧ `enabled`) in SQL for the `reject` effect
 * (`privateConditionRejectSql`) — a paused or non-`auto` row contributes nothing on either
 * side. The execute walk reads no rule at all.
 */
export async function enabledConditionRules(
  db: AnyDb,
  personId: string,
): Promise<PrivateConditionRule[]> {
  const rows = await listPrivateConditionRows(db, personId);
  return rows.flatMap((row) =>
    row.classification === "auto" && row.enabled && row.rule !== null ? [row.rule] : [],
  );
}

/**
 * Residue concept-tag frequencies — the promotion pipeline's demand signal: which concepts the compile
 * lane most often could NOT automate, most-asked first. Maintainer-facing aggregation (no fragment text,
 * no person axis) — the vocabulary growth queue reads counts, never content.
 */
export async function residueConceptTagFrequencies(
  db: AnyDb,
): Promise<Array<{ tag: string; count: number }>> {
  const result = await db.execute(
    sql`SELECT tag, count(*)::int AS count
        FROM ${conditionCompileResidues}, jsonb_array_elements_text(${conditionCompileResidues.conceptTags}) AS tag
        GROUP BY tag
        ORDER BY count DESC, tag ASC`,
  );
  return (result.rows as Array<{ tag: string; count: number }>).map((row) => ({
    tag: row.tag,
    count: row.count,
  }));
}

/** The classify seam the add verb runs — `@matchwire/agent`'s `classifyPrivateCondition`, injected. */
export type ClassifyConditionSeam = (text: string) => Promise<PrivateConditionCompileResult | null>;

/**
 * sha256 hex over the fragment (the `assessment-digest` canonicalization family: one fixed-key object,
 * `JSON.stringify`, hex digest) — the per-person residue dedupe key.
 */
export function conditionResidueDigest(fragment: string): string {
  return createHash("sha256").update(JSON.stringify({ fragment })).digest("hex");
}

async function lockedRows(tx: Transaction, personId: string): Promise<CandidatePrivateCondition[]> {
  // FOR UPDATE on the person's existing rows serializes concurrent saves for the limit check; the person
  // row itself is locked first so two first-ever saves (zero rows to lock) still serialize.
  await tx.select({ id: persons.id }).from(persons).where(eq(persons.id, personId)).for("update");
  return await tx
    .select()
    .from(candidatePrivateConditions)
    .where(eq(candidatePrivateConditions.personId, personId))
    .orderBy(asc(candidatePrivateConditions.position), asc(candidatePrivateConditions.id))
    .for("update");
}

/**
 * Add conditions from ONE raw input (split at Japanese full stops (`。`) and newlines into one row per sentence — the UI and MCP share
 * this path). Every fragment is classified in parallel through the injected seam BEFORE any write; a single
 * failure refuses the whole save. One transaction then appends the rows (`enabled: true` — a person-added
 * row starts live; only a future promotion sweep writes `false`) and upsert-ignores one residue per
 * non-`auto` fragment.
 */
export async function addPrivateConditions(
  db: AnyDb,
  personId: string,
  rawInput: string,
  deps: { classify: ClassifyConditionSeam },
): Promise<CandidatePrivateCondition[]> {
  const fragments = splitPrivateConditionInput(rawInput);
  if (fragments.length === 0) refuse("empty_input");
  const texts = fragments.map((fragment) => {
    const parsed = privateConditionTextSchema.safeParse(fragment);
    if (!parsed.success) refuse("text_too_long");
    return parsed.data;
  });
  // The ceiling is pre-checked BEFORE the classify calls (the row cap is also the LLM-call cap — no spend
  // on rows that cannot land) and re-checked inside the transaction, where it is authoritative.
  const preCount = (await listPrivateConditionRows(db, personId)).length;
  if (preCount + texts.length > PRIVATE_CONDITION_ROWS_MAX) refuse("rows_limit");
  // The LLM calls stay OUTSIDE the transaction (seconds-long holds starve the row locks); the row-count
  // ceiling is re-checked inside, so the worst case of a lost race is a refused save, never an over-limit.
  const results = await Promise.all(texts.map((text) => deps.classify(text)));
  const compiled = texts.map((text, index) => {
    const result = results[index];
    if (result === undefined || result === null) refuse("classification_failed");
    return { text, result };
  });
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    const existing = await lockedRows(tx, personId);
    if (existing.length + compiled.length > PRIVATE_CONDITION_ROWS_MAX) refuse("rows_limit");
    let position = existing.reduce((max, row) => Math.max(max, row.position), -1) + 1;
    const inserted: CandidatePrivateCondition[] = [];
    for (const { text, result } of compiled) {
      const [row] = await tx
        .insert(candidatePrivateConditions)
        .values({
          personId,
          text,
          position: position++,
          classification: result.classification,
          enabled: true,
          rule: result.rule,
        })
        .returning();
      if (row !== undefined) inserted.push(row);
      if (result.classification !== "auto") {
        await tx
          .insert(conditionCompileResidues)
          .values({
            personId,
            fragment: text,
            kind: result.classification,
            conceptTags: result.conceptTags,
            digest: conditionResidueDigest(text),
          })
          .onConflictDoNothing();
      }
    }
    return inserted;
  });
}

/** The classified snapshot the delete-undo path restores — no LLM re-run, byte-identical row content. */
export type PrivateConditionSnapshot = Pick<
  CandidatePrivateCondition,
  "text" | "position" | "classification" | "enabled" | "rule"
>;

/**
 * Delete one row and return its snapshot (the undo toast's restore payload). A missing row refuses —
 * deleting is explicit UI, never idempotent silence.
 */
export async function deletePrivateConditionRow(
  db: AnyDb,
  personId: string,
  rowId: string,
): Promise<PrivateConditionSnapshot> {
  if (!UUID_PATTERN.test(rowId)) refuse("row_not_found");
  const [deleted] = await db
    .delete(candidatePrivateConditions)
    .where(
      and(
        eq(candidatePrivateConditions.id, rowId),
        eq(candidatePrivateConditions.personId, personId),
      ),
    )
    .returning();
  if (deleted === undefined) refuse("row_not_found");
  const { text, position, classification, enabled, rule } = deleted;
  return { text, position, classification, enabled, rule };
}

/**
 * Re-insert a deleted row from its snapshot (undo) — validated against the row contract but never
 * re-classified: the snapshot IS the classification.
 */
export async function restorePrivateConditionRow(
  db: AnyDb,
  personId: string,
  snapshot: PrivateConditionSnapshot,
): Promise<CandidatePrivateCondition> {
  if (!privateConditionTextSchema.safeParse(snapshot.text).success) refuse("invalid_snapshot");
  const coherent = privateConditionCompileResultSchema.safeParse({
    classification: snapshot.classification,
    // The model checks the classifier's answer, which has tags for the residue log. A row has none.
    conceptTags: [],
    rule: snapshot.rule,
  });
  if (!coherent.success) refuse("invalid_snapshot");
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    const existing = await lockedRows(tx, personId);
    if (existing.length + 1 > PRIVATE_CONDITION_ROWS_MAX) refuse("rows_limit");
    const [row] = await tx
      .insert(candidatePrivateConditions)
      .values({
        personId,
        text: snapshot.text,
        position: snapshot.position,
        classification: snapshot.classification,
        enabled: snapshot.enabled,
        rule: snapshot.rule,
      })
      .returning();
    if (row === undefined) throw new Error("private-condition restore inserted no row");
    return row;
  });
}

/**
 * Flip one `auto` row's switch. OFF pauses the rule (kept, not executed); the row itself never moves. A
 * non-`auto` row refuses — the switch does not exist there, in the UI or here.
 */
export async function setPrivateConditionRowEnabled(
  db: AnyDb,
  personId: string,
  rowId: string,
  enabled: boolean,
): Promise<CandidatePrivateCondition> {
  if (!UUID_PATTERN.test(rowId)) refuse("row_not_found");
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(candidatePrivateConditions)
      .where(
        and(
          eq(candidatePrivateConditions.id, rowId),
          eq(candidatePrivateConditions.personId, personId),
        ),
      )
      .limit(1)
      .for("update");
    if (row === undefined) refuse("row_not_found");
    if (row.classification !== "auto") refuse("not_auto_row");
    const [updated] = await tx
      .update(candidatePrivateConditions)
      .set({ enabled, updatedAt: new Date() })
      .where(eq(candidatePrivateConditions.id, rowId))
      .returning();
    if (updated === undefined) throw new Error("private-condition toggle updated no row");
    return updated;
  });
}
