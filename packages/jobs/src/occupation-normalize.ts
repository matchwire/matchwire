import {
  buildNormalizeOccupationsInput,
  NORMALIZE_OCCUPATIONS_MAX_ITEMS,
  type NormalizeOccupationsDeps,
  normalizeOccupations,
  type OccupationTextLang,
} from "@matchwire/agent";
import {
  type AnyDb,
  listOccupationsAwaitingNormalization,
  markOccupationNormalized,
  OCCUPATION_NORMALIZE_RUN_LIMIT,
  reembedOccupations,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import {
  EMBEDDING_MODEL,
  type EmbedTexts,
  EmbeddingUnavailableError,
  embedTexts,
} from "@matchwire/rag";
import { JOB_PRIORITY } from "@matchwire/schema";
import { spendLlmAttempt } from "./llm-spend";
import {
  type OccupationMergeDeps,
  type OccupationMergeResult,
  occupationMergeLogFragment,
  runOccupationMerge,
} from "./occupation-merge";

/**
 * Process unnormalized user entries oldest first. Save each valid result atomically and
 * leave failures unmarked for retry. Stop after three consecutive failed batches. An
 * attempted run with no successful writes must throw so monitoring sees the failure. Keep
 * marks when embeddings are unavailable and count the affected rows for later backfill.
 * Count attempts per batch. Run the duplicate merge even when no new rows were selected
 * (ADR-0237).
 */

/** The Graphile task identifier (crontab + task list). */
export const OCCUPATION_NORMALIZE_TASK = "occupation:normalize";

/**
 * Daily at 20:00 UTC = 05:00 JST — deep-night JST, after the assess and
 * job-fit safety nets (04:00 / 04:30 JST) and before the brief-revision net
 * (06:00 JST), so no two of these rows fire together; the unreferenced-row
 * sweep follows at 05:30 JST. UTC value, JST intent (ADR-0198's maintenance
 * class).
 */
export const OCCUPATION_NORMALIZE_SCHEDULE = "0 20 * * *";

/**
 * Not Graphile's default 25 (which would retry for four days and run beside
 * the next night's row): with the exponential backoff, nine attempts fold
 * into 05:00–06:19 JST, and a tenth would land at 08:34 JST.
 */
export const OCCUPATION_NORMALIZE_MAX_ATTEMPTS = 9;

export const OCCUPATION_NORMALIZE_CRON = `${OCCUPATION_NORMALIZE_SCHEDULE} ${OCCUPATION_NORMALIZE_TASK} ?priority=${JOB_PRIORITY.maintenance}&max=${OCCUPATION_NORMALIZE_MAX_ATTEMPTS}`;

/**
 * Items per model call. Audit ④ measured 20 items at 2,050 input / 1,857
 * output tokens and 9.5–15.6 s; 40 items saved 5% per item, doubled the
 * wall clock and doubled what one failed call loses.
 */
export const OCCUPATION_NORMALIZE_BATCH = 20;

/** Consecutive failed batches after which the rest of the run waits for tomorrow. */
export const OCCUPATION_NORMALIZE_MAX_CONSECUTIVE_FAILURES = 3;

/** Language verdicts counted per run — keys are the result's, values the seam's vocabulary. */
export interface OccupationNormalizeLangCounts {
  ja: number;
  en: number;
  zhHans: number;
  zhHant: number;
  other: number;
}

/** One run's observable outcome (the worker logs it). Counts only — no id, no text. */
export interface OccupationNormalizeResult {
  /** Rows read for this run (at most the run limit). */
  picked: number;
  /** Model calls made (spend), failures included. */
  attempts: number;
  /** Rows marked as tidied occupations (re-embedded below). */
  normalized: number;
  /** Rows marked as not an occupation (kept for their author's chip only). */
  notAnOccupation: number;
  /** Items left unmarked for tomorrow: unanswered, dropped by the seam, or in a failed batch. */
  failed: number;
  /** Rows whose embedding was rebuilt from the tidied material. */
  reembedded: number;
  /**
   * Rows marked as occupations tonight but left without an embedding because
   * the deployment has no embedding provider. Zero on a keyed
   * deployment; `embed-occupations` (`where: "missing"`) fills them later.
   */
  unembedded: number;
  /** The model's language verdicts over the marked rows. */
  byLang: OccupationNormalizeLangCounts;
}

/** Injectable seams (defaults are the real ones). */
export interface OccupationNormalizeDeps {
  /** The run's "now" — the ledger's budget day. */
  now?: () => Date;
  /** Rows read per run; defaults to {@link OCCUPATION_NORMALIZE_RUN_LIMIT}. */
  runLimit?: number;
  /** Items per model call; defaults to {@link OCCUPATION_NORMALIZE_BATCH}. */
  batchSize?: number;
  /** The tidy seam's deps (tests inject `extract`). */
  normalize?: NormalizeOccupationsDeps;
  /** The embedder and its id for the re-embed; defaults to the running ones. */
  embed?: EmbedTexts;
  model?: string;
  list?: typeof listOccupationsAwaitingNormalization;
  mark?: typeof markOccupationNormalized;
  reembed?: typeof reembedOccupations;
  spend?: typeof spendLlmAttempt;
  /** The merge stage's seams; its `model` defaults to this run's `model`. */
  merge?: OccupationMergeDeps;
}

/** The task body's outcome: the tidy's counts and the merge stage's. */
export interface OccupationNormalizeTaskResult extends OccupationNormalizeResult {
  merge: OccupationMergeResult;
}

const LANG_KEY: Record<OccupationTextLang, keyof OccupationNormalizeLangCounts> = {
  ja: "ja",
  en: "en",
  "zh-Hans": "zhHans",
  "zh-Hant": "zhHant",
  other: "other",
};

function isBatchSizeOutOfRange(batchSize: number) {
  return (
    !Number.isInteger(batchSize) || batchSize < 1 || batchSize > NORMALIZE_OCCUPATIONS_MAX_ITEMS
  );
}

/** The one run. Reads, tidies batch by batch, marks, re-embeds; never throws for a failed item. */
export async function runOccupationNormalize(
  db: AnyDb,
  deps: OccupationNormalizeDeps = {},
): Promise<OccupationNormalizeResult> {
  const now = deps.now?.() ?? new Date();
  const runLimit = deps.runLimit ?? OCCUPATION_NORMALIZE_RUN_LIMIT;
  const batchSize = deps.batchSize ?? OCCUPATION_NORMALIZE_BATCH;
  if (isBatchSizeOutOfRange(batchSize)) {
    throw new RangeError(
      `occupation:normalize batchSize must be 1..${NORMALIZE_OCCUPATIONS_MAX_ITEMS}, got ${batchSize}`,
    );
  }
  const list = deps.list ?? listOccupationsAwaitingNormalization;
  const mark = deps.mark ?? markOccupationNormalized;
  const reembed = deps.reembed ?? reembedOccupations;
  const spend = deps.spend ?? spendLlmAttempt;
  const embed = deps.embed ?? embedTexts;
  const model = deps.model ?? EMBEDDING_MODEL;

  const result: OccupationNormalizeResult = {
    picked: 0,
    attempts: 0,
    normalized: 0,
    notAnOccupation: 0,
    failed: 0,
    reembedded: 0,
    unembedded: 0,
    byLang: { ja: 0, en: 0, zhHans: 0, zhHant: 0, other: 0 },
  };
  const rows = await list(db, { limit: runLimit });
  result.picked = rows.length;
  if (rows.length === 0) return result;

  const normalizedIds: string[] = [];
  let consecutiveFailures = 0;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    // The rest waits for tomorrow, uncounted: nothing was attempted for it.
    if (consecutiveFailures >= OCCUPATION_NORMALIZE_MAX_CONSECUTIVE_FAILURES) break;
    const batch = rows.slice(offset, offset + batchSize);
    const input = buildNormalizeOccupationsInput(batch);
    result.attempts += 1;
    const seated = await spend(db, { lane: "occupation_normalize", now }, () =>
      normalizeOccupations(input, {
        telemetry: telemetrySettings("normalize-occupations", { items: batch.length }),
        ...deps.normalize,
      }),
    );
    if (seated === null) {
      result.failed += batch.length;
      consecutiveFailures += 1;
      continue;
    }
    consecutiveFailures = 0;
    const answered = new Set(seated.items.map((item) => item.id));
    result.failed += batch.filter((row) => !answered.has(row.id)).length;
    for (const item of seated.items) {
      const { applied } = await mark(db, {
        id: item.id,
        names: item.names,
        description: item.description,
        notAnOccupation: item.notAnOccupation,
      });
      // Not applied = another writer marked it first, or the row is gone:
      // nothing was written, nothing to count.
      if (!applied) continue;
      result.byLang[LANG_KEY[item.lang]] += 1;
      if (item.notAnOccupation) {
        result.notAnOccupation += 1;
      } else {
        result.normalized += 1;
        normalizedIds.push(item.id);
      }
    }
  }

  // One re-embed for every row that became an occupation tonight — the
  // rejected rows stay outside the index (`suggestibleOccupations`) and
  // need no vector. A provider failure propagates: the marks stand, Graphile
  // retries, and `rag:reembed_all` / the next `missing` fill catches the
  // rows up. The one failure a retry cannot fix — no embedding provider on
  // this deployment — is caught BY TYPE: the marks stand, the rows
  // are counted `unembedded`, and the run returns normally so the night's
  // check-in reads `ok`.
  if (normalizedIds.length > 0) {
    try {
      const { embedded } = await reembed(db, { where: { ids: normalizedIds }, embed, model });
      result.reembedded = embedded;
    } catch (error) {
      if (!(error instanceof EmbeddingUnavailableError)) throw error;
      result.unembedded = normalizedIds.length;
    }
  }
  return result;
}

/**
 * The one failure rule: a run that attempted calls and
 * marked nothing is the night the monitor must see as `error`. A run with
 * nothing to pick, or with one row marked, is `ok` — item failures wait for
 * tomorrow by design.
 */
export function shouldFailRun(result: OccupationNormalizeResult): boolean {
  return result.attempts > 0 && result.normalized + result.notAnOccupation === 0;
}

/** The exception text — counts only. */
export function occupationNormalizeFailureMessage(result: OccupationNormalizeResult): string {
  return `${OCCUPATION_NORMALIZE_TASK}: 0 of ${result.picked} rows marked across ${result.attempts} attempts`;
}

/** The worker's one log line — the tidy's counts, then the merge stage's. Counts only. */
export function occupationNormalizeLogLine(result: OccupationNormalizeTaskResult): string {
  const { byLang } = result;
  return (
    `${OCCUPATION_NORMALIZE_TASK} picked=${result.picked} attempts=${result.attempts} ` +
    `normalized=${result.normalized} notAnOccupation=${result.notAnOccupation} ` +
    `failed=${result.failed} reembedded=${result.reembedded} unembedded=${result.unembedded} ` +
    `lang=ja:${byLang.ja},en:${byLang.en},zhHans:${byLang.zhHans},zhHant:${byLang.zhHant},other:${byLang.other} ` +
    occupationMergeLogFragment(result.merge)
  );
}

/**
 * The Graphile task body, two stages in order: the tidy
 * ({@link runOccupationNormalize}), then the near-duplicate merge
 * (`runOccupationMerge`) over every tidied user-added row — not
 * only tonight's, so a pair the repoint yielded on and a row whose embedding
 * arrived late are judged the next night, and the stage runs on a night the
 * tidy picked nothing. Only then the all-failed night throws
 * ({@link shouldFailRun}), so the check-in reads `error` and the crontab
 * retry fires; the merge is not retried for it (its own night's work is
 * done and idempotent).
 */
export async function runOccupationNormalizeTask(
  db: AnyDb,
  deps: OccupationNormalizeDeps = {},
): Promise<OccupationNormalizeTaskResult> {
  const result = await runOccupationNormalize(db, deps);
  const merge = await runOccupationMerge(db, {
    ...deps.merge,
    model: deps.merge?.model ?? deps.model,
  });
  if (shouldFailRun(result)) throw new Error(occupationNormalizeFailureMessage(result));
  return { ...result, merge };
}
