import {
  type AnyDb,
  chunks,
  countStaleEmbeddings,
  EMBEDDING_DIMENSIONS,
  type EmbeddingRecord,
  getDb,
  jobs,
  persons,
  reembedOccupations,
  staleChunkEmbeddings,
} from "@matchwire/db";
import {
  EMBEDDING_MODEL,
  type EmbedTexts,
  embedTexts,
  reindexJob,
  reindexPerson,
} from "@matchwire/rag";
import { JOB_PRIORITY } from "@matchwire/schema";
import { and, asc, eq, gt, isNotNull, notExists, type SQL } from "drizzle-orm";
import type { Task } from "graphile-worker";
import { z } from "zod";
import { MATCH_RECOMPUTE_ALL_TASK, MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY } from "./match-recompute";

/**
 * The one-off rebuild of every embedding (ADR-0237 D7): the day
 * `EMBEDDING_MODEL` changes, an operator enqueues `rag:reembed_all` by hand
 * (`run-task -- rag:reembed_all --payload '{"scope":"stale"}'`) and the
 * worker remakes every row another embedder made — `chunks` through the
 * ordinary owner re-index (whose diff key carries the embedder, so a
 * byte-identical document is embedded again), `occupations` through
 * `reembedOccupations` — then enqueues one `match:recompute_all` so the
 * stored rankings computed in a mixed space are repaired without waiting
 * for 03:00 JST. ADR-0198's maintenance class, with no crontab row: the spend is
 * the operator's decision, never a deployment's side effect (ADR-0024 — a
 * planned migration, not a config flip), and the operator reads
 * `queue-status`'s stale counts before and after.
 *
 * `scope: "stale"` = rows whose record differs from the running embedder
 * (`countStaleEmbeddings`'s predicates), plus the occupation rows still
 * without a vector; `scope: "all"` = every row, whatever the record says —
 * for a deployment that ran with a non-default `EMBEDDING_MODEL` before the
 * record existed (the backfill wrote the default's literal) or a document
 * shape that changed. Both scopes also walk every owner with no `chunks` row
 * at all — every person, every published job — the owner side of the
 * occupations' `"missing"`: a person saved while the embedder failed has a
 * dead re-index job and no row, and only a walk from the owner tables finds
 * them once the embedder is back. An owner whose document makes no chunk (an
 * empty resume) passes through without an embedding call. Both are
 * idempotent: a re-run of `"stale"` takes only what the previous run did not
 * reach.
 *
 * Two failure postures, as the two engines have them: one owner's re-index
 * failure is counted and the walk goes on (the `match:recompute_all`
 * posture — one bad row must not stop the night); an occupation batch's
 * failure propagates and fails the task, which Graphile retries
 * {@link REEMBED_ALL_MAX_ATTEMPTS} times — under `"stale"` a retry pays only
 * the rest (the owners already remade are current), while under `"all"` the
 * retry's walk remakes every owner again (`rebuild: true` keeps nothing), so
 * an `"all"` that fails at the occupation step is worth a look at the provider
 * before its next attempt. The identifier lives here, not in
 * `@matchwire/schema`: no db choke enqueues it (the queue contract's rule
 * for db-writer-less identifiers, the `match:recompute_all` precedent).
 * The payload is a scope word; no id, no text.
 */

/** The one-off rebuild. Enqueued by an operator, never by a crontab row. */
export const REEMBED_ALL_TASK = "rag:reembed_all";

/** Payload of `rag:reembed_all` — the scope word alone. */
export const reembedAllEnvelope = z.strictObject({
  scope: z.enum(["stale", "all"]),
});
export type ReembedAllPayload = z.infer<typeof reembedAllEnvelope>;

/**
 * Not Graphile's default 25: a failure here is the embedding provider's
 * (an owner's failure never throws), and an operator who sees the job dead
 * in `queue-status` enqueues it again once the provider is back.
 */
export const REEMBED_ALL_MAX_ATTEMPTS = 3;

/** `unsafe_dedupe` under this key: a running or pending rebuild takes no second one beside it. */
export const REEMBED_ALL_JOB_KEY = "rag:reembed_all";

/** Owners per keyset page of the walk. */
export const REEMBED_ALL_PAGE = 200;

/** How many failed owners the task names in its warning. */
const FAILED_OWNERS_LOGGED = 20;

const SECOND_MS = 1000;

/**
 * A job owner whose row is gone (chunks carry no FK). Re-indexing under an
 * organization the job cannot belong to reads "owner invisible" and sweeps
 * the leftover chunks — the re-index's own posture for an erased owner —
 * which is exactly what a rebuild should do with a ghost's stale vectors.
 */
const NO_ORGANIZATION = "00000000-0000-0000-0000-000000000000";

function keysetPageConditions(
  ownerType: "person" | "job",
  scope: ReembedAllPayload["scope"],
  current: EmbeddingRecord,
  after: string | undefined,
) {
  const conditions: SQL[] = [eq(chunks.ownerType, ownerType)];
  if (scope === "stale") conditions.push(staleChunkEmbeddings(current));
  if (after !== undefined) conditions.push(gt(chunks.ownerId, after));
  return conditions;
}

/** One keyset page of the owners of `ownerType` that have no `chunks` row: every person, every published job. */
async function ownersWithoutChunksPage(
  db: AnyDb,
  ownerType: "person" | "job",
  after: string | undefined,
): Promise<string[]> {
  const table = ownerType === "person" ? persons : jobs;
  const noRow = notExists(
    db
      .select({ one: chunks.id })
      .from(chunks)
      .where(and(eq(chunks.ownerType, ownerType), eq(chunks.ownerId, table.id))),
  );
  const conditions: SQL[] = [noRow];
  // A draft has no row by the re-index's own rule (it sweeps one): not an owner to fill.
  if (ownerType === "job") conditions.push(isNotNull(jobs.publishedAt));
  if (after !== undefined) conditions.push(gt(table.id, after));
  const page = await db
    .select({ ownerId: table.id })
    .from(table)
    .where(and(...conditions))
    .orderBy(asc(table.id))
    .limit(REEMBED_ALL_PAGE);
  return page.map((row) => row.ownerId);
}

/**
 * The distinct owners of `ownerType` the scope selects, one keyset page at a
 * time: first the `chunks` owners the scope picks, `ownerId` ascending, then
 * every owner with no row at all, id ascending. An owner the first walk
 * re-indexed has rows by then and is not met again, unless its document now
 * makes none — a second visit that embeds nothing.
 */
export async function* ownersToRebuild(
  db: AnyDb,
  ownerType: "person" | "job",
  scope: ReembedAllPayload["scope"],
  current: EmbeddingRecord,
): AsyncGenerator<string> {
  let after: string | undefined;
  for (;;) {
    const conditions = keysetPageConditions(ownerType, scope, current, after);
    const page = await db
      .selectDistinct({ ownerId: chunks.ownerId })
      .from(chunks)
      .where(and(...conditions))
      .orderBy(asc(chunks.ownerId))
      .limit(REEMBED_ALL_PAGE);
    for (const row of page) yield row.ownerId;
    const last = page.at(-1);
    if (last === undefined || page.length < REEMBED_ALL_PAGE) break;
    after = last.ownerId;
  }
  let missingAfter: string | undefined;
  for (;;) {
    const page = await ownersWithoutChunksPage(db, ownerType, missingAfter);
    yield* page;
    const last = page.at(-1);
    if (last === undefined || page.length < REEMBED_ALL_PAGE) return;
    missingAfter = last;
  }
}

/** The organization a job belongs to, or `undefined` for a job whose row is gone. */
export async function jobOrganization(db: AnyDb, jobId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ organizationId: jobs.organizationId })
    .from(jobs)
    .where(eq(jobs.id, jobId))
    .limit(1);
  return row?.organizationId;
}

/** Injectable seams of the walk; defaults are the real engines. */
export interface ReembedAllDeps {
  embed?: EmbedTexts;
  /** The embedder recorded on every row written, and compared against for `"stale"`. */
  model?: string;
  reindexPerson?: typeof reindexPerson;
  reindexJob?: typeof reindexJob;
  reembedOccupations?: typeof reembedOccupations;
  countStale?: typeof countStaleEmbeddings;
  owners?: typeof ownersToRebuild;
  jobOrganization?: typeof jobOrganization;
  /** Called once per owner whose re-index threw; the walk goes on. */
  onOwnerError?: (owner: { ownerType: "person" | "job"; ownerId: string }, error: unknown) => void;
}

/** What one rebuild did. Counts only — no id, no text. */
export interface ReembedAllResult {
  before: { occupations: number; chunks: number };
  after: { occupations: number; chunks: number };
  /** Owners visited, failed ones included (an owner the first walk swept to no row is visited, and counted, again). */
  owners: number;
  ownersFailed: number;
  chunksInserted: number;
  chunksDeleted: number;
  /** Occupation rows re-embedded. */
  occupations: number;
}

/**
 * The rebuild proper: count → every selected owner ({@link ownersToRebuild}),
 * persons then jobs, each through its own re-index (`rebuild: true` under `"all"`) →
 * the occupation rows (`"stale"` then `"missing"`, or `"all"`) → count.
 */
export async function reembedAll(
  db: AnyDb,
  scope: ReembedAllPayload["scope"],
  deps: ReembedAllDeps = {},
): Promise<ReembedAllResult> {
  const embed = deps.embed ?? embedTexts;
  const model = deps.model ?? EMBEDDING_MODEL;
  const current: EmbeddingRecord = { model, dims: EMBEDDING_DIMENSIONS };
  const countStale = deps.countStale ?? countStaleEmbeddings;
  const owners = deps.owners ?? ownersToRebuild;
  const organizationOf = deps.jobOrganization ?? jobOrganization;
  const doReindexPerson = deps.reindexPerson ?? reindexPerson;
  const doReindexJob = deps.reindexJob ?? reindexJob;
  const doReembedOccupations = deps.reembedOccupations ?? reembedOccupations;
  const reindexDeps = { embed, model, rebuild: scope === "all" };

  const before = await countStale(db, current);
  const result: ReembedAllResult = {
    before,
    after: before,
    owners: 0,
    ownersFailed: 0,
    chunksInserted: 0,
    chunksDeleted: 0,
    occupations: 0,
  };
  for (const ownerType of ["person", "job"] as const) {
    for await (const ownerId of owners(db, ownerType, scope, current)) {
      result.owners += 1;
      try {
        const swap =
          ownerType === "person"
            ? await doReindexPerson(db, { personId: ownerId }, reindexDeps)
            : await doReindexJob(
                db,
                {
                  organizationId: (await organizationOf(db, ownerId)) ?? NO_ORGANIZATION,
                  jobId: ownerId,
                },
                reindexDeps,
              );
        result.chunksInserted += swap.inserted;
        result.chunksDeleted += swap.deleted;
      } catch (error) {
        result.ownersFailed += 1;
        deps.onOwnerError?.({ ownerType, ownerId }, error);
      }
    }
  }

  // The occupation rows: a throw here is the task's throw (the choke's own
  // contract — nothing written for the failed batch, earlier batches kept).
  const wheres = scope === "stale" ? (["stale", "missing"] as const) : (["all"] as const);
  for (const where of wheres) {
    result.occupations += (await doReembedOccupations(db, { where, embed, model })).embedded;
  }

  result.after = await countStale(db, current);
  return result;
}

/** Injectable seams of the task body; defaults resolve at RUN time (the reindex posture). */
export interface ReembedAllTaskDeps extends ReembedAllDeps {
  db?: () => AnyDb;
  now?: () => number;
}

/**
 * Build the `rag:reembed_all` task body: parse the scope before any DB
 * access, run {@link reembedAll}, log ONE line of counts (before/after the
 * walk, owners, swaps, occupations, seconds — never a text, never an id),
 * name the first {@link FAILED_OWNERS_LOGGED} failed owners as `type:id` in
 * a warning, and enqueue one `match:recompute_all` under the bootstrap key
 * (`unsafe_dedupe`, the sweep band) so the rankings computed in the mixed
 * space are repaired now. `after` above zero, or `ownersFailed` above zero
 * (the only signal for an owner that had no row, which no stale count sees),
 * means an owner failed or a document moved mid-walk: the operator enqueues
 * the same command again.
 */
export function makeReembedAllTask(deps: ReembedAllTaskDeps = {}): Task {
  return async (rawPayload, helpers) => {
    const payload = reembedAllEnvelope.parse(rawPayload);
    const db = (deps.db ?? getDb)();
    const now = deps.now ?? Date.now;
    const model = deps.model ?? EMBEDDING_MODEL;
    const startedAt = now();
    const failedOwners: string[] = [];
    const result = await reembedAll(db, payload.scope, {
      ...deps,
      model,
      onOwnerError: (owner, error) => {
        if (failedOwners.length < FAILED_OWNERS_LOGGED) {
          failedOwners.push(`${owner.ownerType}:${owner.ownerId}`);
        }
        deps.onOwnerError?.(owner, error);
      },
    });
    const seconds = ((now() - startedAt) / SECOND_MS).toFixed(1);
    helpers.logger.info(
      `${REEMBED_ALL_TASK} scope=${payload.scope} model=${model} ` +
        `before=occ:${result.before.occupations}/chunks:${result.before.chunks} ` +
        `owners=${result.owners} ownersFailed=${result.ownersFailed} ` +
        `chunksInserted=${result.chunksInserted} chunksDeleted=${result.chunksDeleted} ` +
        `occupations=${result.occupations} ` +
        `after=occ:${result.after.occupations}/chunks:${result.after.chunks} seconds=${seconds}`,
    );
    if (result.ownersFailed > 0) {
      helpers.logger.warn(
        `${REEMBED_ALL_TASK} failed owners (first ${FAILED_OWNERS_LOGGED}): ${failedOwners.join(" ")}`,
      );
    }
    await helpers.addJob(
      MATCH_RECOMPUTE_ALL_TASK,
      {},
      {
        jobKey: MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY,
        jobKeyMode: "unsafe_dedupe",
        priority: JOB_PRIORITY.sweep,
      },
    );
  };
}

export const reembedAllTask: Task = makeReembedAllTask();
