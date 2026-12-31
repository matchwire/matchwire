import { type AnyDb, getDb } from "@matchwire/db";
import { type MatchOwner, reindexJob, reindexPerson } from "@matchwire/rag";
import { JOB_PRIORITY, reindexJobEnvelope, reindexPersonEnvelope } from "@matchwire/schema";
import type { JobHelpers, Task } from "graphile-worker";
import {
  MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS,
  MATCH_RECOMPUTE_OWNER_TASK,
  type MatchRecomputeOwnerPayload,
  matchRecomputeOwnerJobKey,
} from "./match-recompute";

/**
 * Task bodies for the re-index pipeline. Task identifiers and payload
 * envelopes live in `@matchwire/schema`; the product's enqueue side
 * is the `@matchwire/db` write choke points, which insert the job row inside
 * their own transaction.
 * Payloads are IDS ONLY — never the canonical document: no PII lands in
 * `graphile_worker` tables (which no erasure sweep covers), and the task
 * re-reads current state at run time, so N queued re-indexes for one owner
 * converge on the latest document.
 *
 * What chains here: after the chunks landed, ONE `match:recompute_owner`
 * for the owner (`fanOut: true`, keyed per owner so a burst of re-indexes
 * folds into one pending recompute) — the first trigger of the match
 * precompute (ADR-0072). The tasks of this file chain no other job.
 */

/** The one follow-on job of a successful re-index, through the worker's own `helpers.addJob`. */
async function chainMatchRecompute(helpers: JobHelpers, owner: MatchOwner): Promise<void> {
  const payload: MatchRecomputeOwnerPayload = { ...owner, fanOut: true };
  await helpers.addJob(MATCH_RECOMPUTE_OWNER_TASK, payload, {
    jobKey: matchRecomputeOwnerJobKey(owner),
    maxAttempts: MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS,
    // Write-driven owner recompute is the reaction class (ADR-0198): the
    // SAME task carries the sweep band when the nightly floor fans it out —
    // the priority is a property of the enqueue, not of the task.
    priority: JOB_PRIORITY.reaction,
  });
}

// Payloads crossing the queue parse before touching
// anything — a malformed payload is rejected before any DB access.

/**
 * Injectable seams default to real implementations; tests inject fakes
 * through the factory instead of
 * `vi.mock`ing modules.
 */
export interface ReindexTaskDeps {
  db?: () => AnyDb;
  reindexPerson?: typeof reindexPerson;
  reindexJob?: typeof reindexJob;
}

/** Build the `rag:reindex_person` task body with injected seams. */
export function makeReindexPersonTask(deps: ReindexTaskDeps = {}): Task {
  return async (rawPayload, helpers) => {
    // Defaults resolve lazily at RUN time (a module-load resolution would
    // capture test mocks' incomplete surfaces).
    const db = deps.db ?? getDb;
    const doReindex = deps.reindexPerson ?? reindexPerson;
    const payload = reindexPersonEnvelope.parse(rawPayload);
    await doReindex(db(), payload);
    // Only after the chunks landed — a failed re-index throws above and
    // enqueues nothing (its Graphile retry chains on success).
    await chainMatchRecompute(helpers, { ownerType: "person", ownerId: payload.personId });
  };
}

/** Build the `rag:reindex_job` task body with injected seams. */
export function makeReindexJobTask(deps: ReindexTaskDeps = {}): Task {
  return async (rawPayload, helpers) => {
    const db = deps.db ?? getDb;
    const doReindex = deps.reindexJob ?? reindexJob;
    const payload = reindexJobEnvelope.parse(rawPayload);
    await doReindex(db(), payload);
    await chainMatchRecompute(helpers, { ownerType: "job", ownerId: payload.jobId });
  };
}

export const reindexPersonTask: Task = makeReindexPersonTask();

export const reindexJobTask: Task = makeReindexJobTask();
