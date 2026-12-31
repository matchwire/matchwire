import {
  type AnyDb,
  chunks,
  getDb,
  hasAnyMatchRankings,
  matchRankingsFreshness,
} from "@matchwire/db";
import { MATCH_RECOMPUTE_FANOUT, type MatchOwner, recomputeMatchesForOwner } from "@matchwire/rag";
import { JOB_PRIORITY } from "@matchwire/schema";
import { and, asc, eq, gt } from "drizzle-orm";
import type { AddJobFunction, Task } from "graphile-worker";
import { z } from "zod";

/**
 * The triggers of the match precompute (ADR-0072): WHEN `match_rankings` is
 * recomputed, and for whom. The engine (`recomputeMatchesForOwner`) lives in
 * `@matchwire/rag`; this module only decides when to call it.
 *
 * Three triggers, one engine:
 * - after a re-index, the owner's own table (`match:recompute_owner` with
 *   `fanOut: true`), chained from the reindex task bodies;
 * - from that run, EVERY counterpart the stored ranking names — fan-out ≡
 *   stored depth ({@link MATCH_RECOMPUTE_FANOUT}), `fanOut: false` so the
 *   second hop never fans out again: one re-index is at most 1 + depth
 *   recomputes;
 * - nightly, every owner that has chunks (`match:recompute_all`) — a pure
 *   repair floor (ADR-0198's maintenance class: event-driven primary, nightly walk
 *   as safety net), NOT an experience requirement: it exists for the
 *   counterparts no fan-out can structurally reach (a table that ranks the
 *   owner while the owner's table does not rank it back) — plus the same
 *   walk once at worker start while the table is still empty.
 *
 * Task identifiers live here rather than in `@matchwire/schema`: no
 * `@matchwire/db` choke point enqueues either task (the queue contract's own
 * rule for db-writer-less identifiers). Payloads carry ids only — no PII in
 * `graphile_worker` tables — and no task here writes `impressions`.
 */

/** One owner's forward table, optionally fanning out to its top counterparts. */
export const MATCH_RECOMPUTE_OWNER_TASK = "match:recompute_owner";
/** Every owner with chunks, persons then jobs — the nightly safety net. */
export const MATCH_RECOMPUTE_ALL_TASK = "match:recompute_all";

/**
 * 18:00 UTC = 03:00 JST — deep-night JST (ADR-0198 maintenance class). The
 * heaviest DB-bound cron shares its slot with no other daily or weekly entry
 * (the org-signup purge fires at 02:30 JST, the phone-verification purge at 03:30).
 * A repair-floor cadence, independent of any experience requirement, which
 * the fan-out serves. UTC value, JST intent.
 */
export const MATCH_RECOMPUTE_ALL_SCHEDULE = "0 18 * * *";
export const MATCH_RECOMPUTE_ALL_CRON = `${MATCH_RECOMPUTE_ALL_SCHEDULE} ${MATCH_RECOMPUTE_ALL_TASK} ?priority=${JOB_PRIORITY.sweep}`;

/**
 * Retry budget of `match:recompute_owner` — the non-ATS default band. The
 * one permanent failure (a job whose row is gone while its chunks linger)
 * must not be retried 25 times.
 */
export const MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS = 3;

/** Owners per keyset page of the nightly walk. */
export const MATCH_RECOMPUTE_ALL_PAGE = 200;

/**
 * The bootstrap enqueue's job key, with `unsafe_dedupe`: a restart storm
 * must not stack a second full walk behind one already running or pending.
 */
export const MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY = "match:recompute_all:bootstrap";

/** Payload of `match:recompute_owner` — ids only. */
export const matchRecomputeOwnerEnvelope = z.strictObject({
  ownerType: z.enum(["person", "job"]),
  ownerId: z.uuid(),
  fanOut: z.boolean(),
});
export type MatchRecomputeOwnerPayload = z.infer<typeof matchRecomputeOwnerEnvelope>;

/**
 * One pending row per owner: a burst of re-indexes for one owner folds into
 * one pending recompute (`jobKeyMode` stays the default `replace`, which
 * re-keys a LOCKED row and creates a new one — the state after the latest
 * re-index is always computed once more).
 */
export function matchRecomputeOwnerJobKey(owner: MatchOwner): string {
  return `match:recompute:${owner.ownerType}:${owner.ownerId}`;
}

/** Injectable seams of the owner task; defaults resolve at RUN time (the reindex posture). */
export interface MatchRecomputeOwnerTaskDeps {
  db?: () => AnyDb;
  recompute?: typeof recomputeMatchesForOwner;
}

export function makeMatchRecomputeOwnerTask(deps: MatchRecomputeOwnerTaskDeps = {}): Task {
  return async (rawPayload, helpers) => {
    const db = deps.db ?? getDb;
    const recompute = deps.recompute ?? recomputeMatchesForOwner;
    // Parse before any DB access — a malformed payload is rejected first.
    const payload = matchRecomputeOwnerEnvelope.parse(rawPayload);
    const owner: MatchOwner = { ownerType: payload.ownerType, ownerId: payload.ownerId };
    // A throw here is the Graphile retry (maxAttempts set by the enqueuer).
    const result = await recompute(db(), owner);
    let enqueued = 0;
    if (payload.fanOut) {
      const counterpartType = owner.ownerType === "person" ? "job" : "person";
      for (const ownerId of result.counterpartIds.slice(0, MATCH_RECOMPUTE_FANOUT)) {
        const counterpart: MatchOwner = { ownerType: counterpartType, ownerId };
        const fanOutPayload: MatchRecomputeOwnerPayload = { ...counterpart, fanOut: false };
        await helpers.addJob(MATCH_RECOMPUTE_OWNER_TASK, fanOutPayload, {
          jobKey: matchRecomputeOwnerJobKey(counterpart),
          maxAttempts: MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS,
          // The fan-out is repair-floor work (ADR-0199, the sweep band); the
          // reindex chain enqueues the SAME task at the reaction band — the
          // priority is a property of the enqueue, not of the task.
          priority: JOB_PRIORITY.sweep,
        });
        enqueued += 1;
      }
    }
    helpers.logger.info(
      `${MATCH_RECOMPUTE_OWNER_TASK} owner=${owner.ownerType}:${owner.ownerId} rows=${result.rows} fanOut=${enqueued}`,
    );
  };
}

/** The production `match:recompute_owner` body. */
export const matchRecomputeOwnerTask: Task = makeMatchRecomputeOwnerTask();

/** Injectable seams of the full walk. */
export interface RecomputeAllMatchesDeps {
  recompute?: typeof recomputeMatchesForOwner;
  /** The clock every owner's `computedAt` is read from. */
  now?: () => Date;
  /** Called once per owner whose recompute threw; the walk goes on. */
  onOwnerError?: (owner: MatchOwner, error: unknown) => void;
}

/** What the walk visited and stored. */
export interface RecomputeAllMatchesResult {
  /** Persons with chunks that were visited (failed ones included). */
  persons: number;
  /** Jobs with chunks that were visited (failed ones included). */
  jobs: number;
  /** Stored rows, both directions summed. */
  rows: number;
  /** Owners whose recompute threw. */
  failed: number;
}

/** The distinct owners of `ownerType` that have chunks, `ownerId` ascending, one keyset page at a time. */
async function* ownersWithChunks(
  db: AnyDb,
  ownerType: MatchOwner["ownerType"],
): AsyncGenerator<string> {
  let after: string | undefined;
  for (;;) {
    const page = await db
      .selectDistinct({ ownerId: chunks.ownerId })
      .from(chunks)
      .where(
        after === undefined
          ? eq(chunks.ownerType, ownerType)
          : and(eq(chunks.ownerType, ownerType), gt(chunks.ownerId, after)),
      )
      .orderBy(asc(chunks.ownerId))
      .limit(MATCH_RECOMPUTE_ALL_PAGE);
    for (const row of page) yield row.ownerId;
    const last = page.at(-1);
    if (last === undefined || page.length < MATCH_RECOMPUTE_ALL_PAGE) return;
    after = last.ownerId;
  }
}

/**
 * Recompute the forward table of EVERY owner that has chunks — persons
 * first, then jobs, each in `ownerId` order through keyset pages of
 * {@link MATCH_RECOMPUTE_ALL_PAGE} — one owner at a time, each its own short
 * transaction. The pure repair floor (ADR-0198): freshness within a day is
 * owned by the event-driven lane (`match:recompute_owner` + its full-depth
 * fan-out), and this walk repairs what no fan-out structurally reaches, so
 * its cadence is independent of any experience requirement. No fan-out: the
 * walk already covers everyone. One owner's failure is counted and reported
 * through `onOwnerError`, never thrown, so a single lingering chunk cannot
 * stop the nightly net halfway. An owner without chunks is not visited (a
 * table it may still have is left as it stands — the engine drops it on that
 * owner's next re-index). Idempotent: the same tree twice under a fixed
 * clock leaves the same row set.
 */
export async function recomputeAllMatches(
  db: AnyDb,
  deps: RecomputeAllMatchesDeps = {},
): Promise<RecomputeAllMatchesResult> {
  const recompute = deps.recompute ?? recomputeMatchesForOwner;
  const engineDeps = deps.now === undefined ? {} : { now: deps.now };
  const result: RecomputeAllMatchesResult = { persons: 0, jobs: 0, rows: 0, failed: 0 };
  for (const ownerType of ["person", "job"] as const) {
    for await (const ownerId of ownersWithChunks(db, ownerType)) {
      const owner: MatchOwner = { ownerType, ownerId };
      if (ownerType === "person") result.persons += 1;
      else result.jobs += 1;
      try {
        result.rows += (await recompute(db, owner, engineDeps)).rows;
      } catch (error) {
        result.failed += 1;
        deps.onOwnerError?.(owner, error);
      }
    }
  }
  return result;
}

/** How many failed owners the task names in its warning. */
const FAILED_OWNERS_LOGGED = 20;

/** Injectable seams of the walk task. */
export interface MatchRecomputeAllTaskDeps {
  db?: () => AnyDb;
  recomputeAll?: typeof recomputeAllMatches;
  freshness?: typeof matchRankingsFreshness;
  /** The clock `oldestAgeHours` is measured against. */
  now?: () => Date;
}

const HOUR_MS = 3_600_000;

/** `oldestAgeHours=` value: hours to one decimal, `none` while no table is stored. */
function oldestAgeHours(now: Date, oldestComputedAt: Date | null): string {
  if (oldestComputedAt === null) return "none";
  return ((now.getTime() - oldestComputedAt.getTime()) / HOUR_MS).toFixed(1);
}

/**
 * Build the `match:recompute_all` task body — the repair floor's fire point
 * (ADR-0198; see {@link recomputeAllMatches} for the class ruling). The
 * payload is ignored (the crontab sends `{}`), the walk is logged on EVERY
 * fire — an empty tree included, so "did the walk run" is answerable — and
 * the task never throws: a green check-in means "the walk ran", per-owner
 * failures are visible in the warning (a throw would re-run the whole walk
 * up to 25 times). BEFORE the walk it reads the stored face's freshness
 * once, so the one info line also answers "how stale had the face grown
 * since the last repair" — after the walk every table is new and the answer
 * is gone.
 */
export function makeMatchRecomputeAllTask(deps: MatchRecomputeAllTaskDeps = {}): Task {
  return async (_payload, helpers) => {
    const db = deps.db ?? getDb;
    const recomputeAll = deps.recomputeAll ?? recomputeAllMatches;
    const freshness = deps.freshness ?? matchRankingsFreshness;
    const now = deps.now ?? (() => new Date());
    const before = await freshness(db());
    const failedOwners: string[] = [];
    const result = await recomputeAll(db(), {
      onOwnerError: (owner) => {
        if (failedOwners.length < FAILED_OWNERS_LOGGED) {
          failedOwners.push(`${owner.ownerType}:${owner.ownerId}`);
        }
      },
    });
    helpers.logger.info(
      `${MATCH_RECOMPUTE_ALL_TASK} persons=${result.persons} jobs=${result.jobs} rows=${result.rows} failed=${result.failed} tables=${before.tables} oldestAgeHours=${oldestAgeHours(now(), before.oldestComputedAt)}`,
    );
    if (result.failed > 0) {
      helpers.logger.warn(
        `${MATCH_RECOMPUTE_ALL_TASK} failed owners (first ${FAILED_OWNERS_LOGGED}): ${failedOwners.join(" ")}`,
      );
    }
  };
}

/** The production `match:recompute_all` body. */
export const matchRecomputeAllTask: Task = makeMatchRecomputeAllTask();

/**
 * Whether the worker should enqueue a full walk at start: the table is empty
 * while something is indexed — the first boot after the precompute shipped,
 * or a reset — so the nightly cron would leave serving cold for up to a day.
 */
export async function shouldBootstrapMatchRecompute(db: AnyDb): Promise<boolean> {
  if (await hasAnyMatchRankings(db)) return false;
  const anyChunk = await db.select({ id: chunks.id }).from(chunks).limit(1);
  return anyChunk.length > 0;
}

/** The host wiring of {@link bootstrapMatchRecompute}. */
export interface BootstrapMatchRecomputeInput {
  db: AnyDb;
  /** The runner's `addJob` — the worker's own pool, no second pool opened. */
  addJob: AddJobFunction;
  logger?: { info(message: string): void };
}

/**
 * Enqueue one `match:recompute_all` when {@link shouldBootstrapMatchRecompute}
 * says so — keyed with `unsafe_dedupe`, so a pending OR running walk under
 * the same key (a restart storm) adds nothing. `replace` would re-key a
 * running walk and stack a new one behind it on every restart.
 */
export async function bootstrapMatchRecompute(
  input: BootstrapMatchRecomputeInput,
): Promise<{ enqueued: boolean }> {
  if (!(await shouldBootstrapMatchRecompute(input.db))) return { enqueued: false };
  await input.addJob(
    MATCH_RECOMPUTE_ALL_TASK,
    {},
    {
      jobKey: MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY,
      jobKeyMode: "unsafe_dedupe",
      // The bootstrap is the nightly walk fired early — same sweep band as
      // its cron row (ADR-0199).
      priority: JOB_PRIORITY.sweep,
    },
  );
  input.logger?.info(
    `${MATCH_RECOMPUTE_ALL_TASK} bootstrap enqueued (match_rankings empty, chunks present)`,
  );
  return { enqueued: true };
}
