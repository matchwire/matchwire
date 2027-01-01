// Reading again what GitHub transiently failed to answer (docs/decisions/0007).
// The merge tools' reads up to the merge go through here: a failure `transient`
// (github-read.ts — the one definition) names is read again after a pause, at
// most twice, and every pause of one automerge run is drawn from one budget.
// The budget is a file because the run is three processes — the loop, the gate
// and the stack driver — and it is one budget so that retrying never adds more
// than a minute of waiting to a run. It bounds the pauses, not the attempts: a
// read that hangs is cut by the reader's own thirty-second timeout.
//
// A read still unanswered after that is `unread`: the caller exits
// `UNREAD_EXIT` instead of its quiet "not ready" 1, and the loop counts the
// stack as failed. Nothing here decides a merge, and no write is retried.
import { appendFileSync, readFileSync } from "node:fs";
import { GitHubReadError, githubRead, quotaExhausted, transient } from "./github-read.ts";

/** The pauses before the second and the third attempt. */
export const RETRY_DELAYS_MS = [2_000, 5_000];
/** Every pause one run may spend, across its processes. */
export const RETRY_BUDGET_MS = 60_000;
/** A gate or stack driver whose read stayed unanswered: neither green nor "not ready". */
export const UNREAD_EXIT = 3;
/** The run's shared ledger: `wait <ms>` and `unread <sentence>` lines. */
export const LEDGER_ENV = "MW_READ_RETRY_LEDGER";
/** Test seam (the `MW_*` convention, repo-root.mjs): comma-separated pauses. */
export const DELAYS_ENV = "MW_READ_RETRY_DELAYS_MS";

export type RetryPolicy = {
  delays: readonly number[];
  budget: number;
  spent: () => number;
  wait: (ms: number) => void;
};

const ledgerLines = (env: NodeJS.ProcessEnv, word: string): string[] => {
  const path = env[LEDGER_ENV];
  if (!path) return [];
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line.startsWith(`${word} `))
    .map((line) => line.slice(word.length + 1));
};
const record = (env: NodeJS.ProcessEnv, line: string) => {
  if (env[LEDGER_ENV]) appendFileSync(env[LEDGER_ENV], `${line}\n`);
};

let waitedHere = 0;
export function retryPolicy(env: NodeJS.ProcessEnv = process.env): RetryPolicy {
  const seam = env[DELAYS_ENV];
  return {
    delays: seam === undefined ? RETRY_DELAYS_MS : seam.split(",").map(Number),
    budget: RETRY_BUDGET_MS,
    // Without a ledger (a gate run by hand) the process is the whole run.
    spent: () =>
      env[LEDGER_ENV]
        ? ledgerLines(env, "wait").reduce((sum, ms) => sum + Number(ms), 0)
        : waitedHere,
    wait: (ms) => {
      waitedHere += ms;
      record(env, `wait ${ms}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
  };
}

/** The read failure inside a throw, through the paging rule's wrapper. */
const readError = (error: unknown): GitHubReadError | null => {
  const inner =
    (error as { name?: string })?.name === "PagedReadError" ? (error as Error).cause : error;
  return inner instanceof GitHubReadError ? inner : null;
};
/** Whether a throw is a read GitHub transiently failed to answer. */
export const transientRead = (error: unknown): boolean => transient(readError(error)?.failure);
/**
 * The read failure inside a throw when it is an exhausted quota, else `null`.
 * Never read again here: at its list the sweep decides whether the reset is worth
 * waiting for (automerge-loop.mjs), outside the pause budget above; the stack
 * driver ends unread.
 */
export const quotaRead = (error: unknown): GitHubReadError | null => {
  const read = readError(error);
  return read !== null && quotaExhausted(read.failure) ? read : null;
};

/**
 * `read()`, again while it fails transiently, a pause is left and the budget
 * covers it. Throws the last failure: `transientRead` of it is "unread".
 */
export function retrying<T>(read: () => T, policy: RetryPolicy = retryPolicy()): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return read();
    } catch (error) {
      const delay = policy.delays[attempt];
      if (!transientRead(error) || delay === undefined || policy.spent() + delay > policy.budget)
        throw error;
      policy.wait(delay);
    }
  }
}

/**
 * One GitHub read as JSON under `env`'s token, read again as above. `fields`
 * are those of a GraphQL query, never of a mutation: it may be sent again.
 */
export function readJson(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  fields: Record<string, string> = {},
): unknown {
  const read = () => githubRead(path, undefined, env, undefined, fields);
  return JSON.parse(retrying(read, retryPolicy(env)).toString());
}

/** A transport whose reads are read again as above; its download and writes are untouched. */
export function retryingTransport<
  T extends { api: (path: string) => unknown; diff: (i: never) => Buffer },
>(t: T): T {
  return {
    ...t,
    api: (path: string) => retrying(() => t.api(path)),
    diff: (identity: never) => retrying(() => t.diff(identity)),
  };
}

/** The sentence for an unread failure (sanitized by github-read.ts), left for the loop. */
export function noteUnread(failure: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const sentence =
    readError(failure)?.message ?? (failure as { reason?: string })?.reason ?? "GitHub read failed";
  record(env, `unread ${sentence}`);
  return sentence;
}
/** The unread sentences recorded so far, oldest first. */
export const unreadNotes = (env: NodeJS.ProcessEnv = process.env): string[] =>
  ledgerLines(env, "unread");
