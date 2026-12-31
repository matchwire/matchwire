import { requireDatabaseUrl } from "@matchwire/db";
import { makeWorkerUtils, type WorkerUtils } from "graphile-worker";

/**
 * The process-wide WorkerUtils is one lazily created instance with
 * one connection pool per process, which {@link ensureWorkerSchema} uses to
 * install the queue schema. Domain writes do not enqueue through it: they
 * enqueue in their own transaction, in the `@matchwire/db` choke points (raw
 * SQL `graphile_worker.add_job`).
 */

let utilsPromise: Promise<WorkerUtils> | null = null;

/** Get (creating at most once per process) the shared WorkerUtils. */
export function getWorkerUtils(): Promise<WorkerUtils> {
  if (utilsPromise === null) {
    const pending: Promise<WorkerUtils> = (async () =>
      makeWorkerUtils({ connectionString: requireDatabaseUrl() }))().catch((error) => {
      // A failed construction must not poison every later call — but only
      // clear OUR promise (a release + re-get may already own the slot).
      if (utilsPromise === pending) {
        utilsPromise = null;
      }
      throw error;
    });
    utilsPromise = pending;
  }
  return utilsPromise;
}

/** Release the shared WorkerUtils (its pool); the next get re-creates it. */
export async function releaseWorkerUtils(): Promise<void> {
  if (utilsPromise === null) {
    return;
  }
  const pending = utilsPromise;
  utilsPromise = null;
  await (await pending).release();
}

/**
 * Idempotent `graphile_worker` schema bootstrap. The
 * `@matchwire/db` choke points enqueue via raw SQL `add_job`, which needs
 * the schema to exist — there is no lazy install on that path. Call once at
 * startup of every long-lived writer process (web server, backend/MCP
 * server; the worker itself migrates via `run()`).
 */
export async function ensureWorkerSchema(): Promise<void> {
  const utils = await getWorkerUtils();
  await utils.migrate();
}
