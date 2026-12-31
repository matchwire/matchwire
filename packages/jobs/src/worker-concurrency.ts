/**
 * Explicit worker parallelism. graphile-worker's default
 * concurrency of 1 runs the whole task list — reindex phases, LLM
 * calls, import processing, notification fan-out, and the cron
 * scans — down a single serial lane, so one slow job blocks everything
 * behind it (head-of-line blocking). The default and bounds below make the
 * parallelism explicit and env-tunable without touching either connection
 * pool (graphile-worker `maxPoolSize` and the `@matchwire/db` pg Pool both
 * default to 10 — the upper bound stays inside both).
 */

export const WORKER_CONCURRENCY_ENV = "MW_WORKER_CONCURRENCY";
export const WORKER_CONCURRENCY_DEFAULT = 5;
export const WORKER_CONCURRENCY_MIN = 1;
export const WORKER_CONCURRENCY_MAX = 10;

/** Digits only — rejects signs, decimals, whitespace, and the empty string. */
const INTEGER_PATTERN = /^\d+$/;

function isOutOfRange(value: number) {
  return value < WORKER_CONCURRENCY_MIN || value > WORKER_CONCURRENCY_MAX;
}

/**
 * Resolve the worker's job concurrency from the given environment. Unset
 * ⇒ {@link WORKER_CONCURRENCY_DEFAULT}; an in-range integer string ⇒ that
 * integer; anything else (non-integer, out of range, empty) throws — a
 * misconfiguration must fail startup loudly, never silently fall back to
 * the default (explicit + hard error).
 */
export function resolveWorkerConcurrency(env: Record<string, string | undefined>): number {
  const raw = env[WORKER_CONCURRENCY_ENV];
  if (raw === undefined) {
    return WORKER_CONCURRENCY_DEFAULT;
  }
  if (!INTEGER_PATTERN.test(raw)) {
    throw new Error(
      `${WORKER_CONCURRENCY_ENV} must be an integer between ${WORKER_CONCURRENCY_MIN} and ${WORKER_CONCURRENCY_MAX}, got ${JSON.stringify(raw)}`,
    );
  }
  const value = Number.parseInt(raw, 10);
  if (isOutOfRange(value)) {
    throw new Error(
      `${WORKER_CONCURRENCY_ENV} must be an integer between ${WORKER_CONCURRENCY_MIN} and ${WORKER_CONCURRENCY_MAX}, got ${raw}`,
    );
  }
  return value;
}
