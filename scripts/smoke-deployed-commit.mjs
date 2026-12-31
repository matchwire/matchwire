// Compare the answering process with the release (ADR-0035). A redeployed service must
// serve that exact commit. A skipped service may also serve an ancestor. During a rollout
// both containers can answer, so require consecutive successes. Services without public
// endpoints rely on the deployment record alone. Use only Node built-ins because this job
// skips installation. Exit 1 means the deadline passed and exit 2 means the inputs
// prevented comparison.
import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const CONSECUTIVE_PASSES = 3;
export const POLL_INTERVAL_MS = 5_000;
export const DEADLINE_MS = 90_000;
export const READ_TIMEOUT_MS = 10_000;

/** The endpoint did not give a usable answer (see `readCommit`, `readEndpoint`). */
export const UNREADABLE = Symbol("unreadable");

const SHA = /^[0-9a-f]{40}$/;
const STATUSES = new Set(["SUCCESS", "SKIPPED"]);

/** An input the comparison cannot run on — the CLI turns it into exit 2. */
export class InputError extends Error {}

/**
 * The `commit` an endpoint's body names: the full lowercase SHA, `null` when
 * the process withholds it, or UNREADABLE for anything else. `status` is not
 * looked at — that is the endpoint probe's job.
 *
 * @param {string} body The response body, as text.
 * @returns {string | null | typeof UNREADABLE}
 */
export function readCommit(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return UNREADABLE;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return UNREADABLE;
  if (!Object.hasOwn(parsed, "commit")) return UNREADABLE;
  const { commit } = parsed;
  if (commit === null) return null;
  return typeof commit === "string" && SHA.test(commit) ? commit : UNREADABLE;
}

/**
 * The verdict for one service.
 *
 * @param {object} input
 * @param {string} input.status Railway's record for the release commit.
 * @param {string} input.release The release commit.
 * @param {string | null | typeof UNREADABLE} input.observed What the endpoint named.
 * @param {(observed: string, release: string) => "ancestor" | "not-ancestor" | "unknown-commit"} input.isAncestor
 * @returns {{ ok: true, reason: "equal" | "ancestor" } | { ok: false, reason: "stale" | "not-ancestor" | "unknown-commit" | "null" | "unreadable" }}
 */
export function judge({ status, release, observed, isAncestor }) {
  if (!STATUSES.has(status)) {
    throw new InputError(`status must be SUCCESS or SKIPPED, got '${String(status)}'`);
  }
  if (typeof release !== "string" || !SHA.test(release)) {
    throw new InputError("the release commit must be a full 40-character lowercase SHA");
  }
  if (observed === UNREADABLE) return { ok: false, reason: "unreadable" };
  if (observed === null) return { ok: false, reason: "null" };
  if (observed === release) return { ok: true, reason: "equal" };
  if (status === "SUCCESS") return { ok: false, reason: "stale" };
  const ancestry = isAncestor(observed, release);
  if (ancestry === "ancestor") return { ok: true, reason: "ancestor" };
  return { ok: false, reason: ancestry === "not-ancestor" ? "not-ancestor" : "unknown-commit" };
}

/**
 * `git merge-base --is-ancestor` over the checkout in `cwd`: exit 0 is an
 * ancestor, 1 is not, anything else means the history does not hold the
 * commit. The smoke job's checkout is a partial clone (commits only), where
 * git would otherwise try to FETCH a commit it does not have; a commit the
 * release history lacks is the answer here, not a reason to go to the network.
 */
export function gitIsAncestor(observed, release, { cwd = process.cwd() } = {}) {
  const { status } = spawnSync("git", ["merge-base", "--is-ancestor", observed, release], {
    cwd,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    stdio: "ignore",
  });
  if (status === 0) return "ancestor";
  if (status === 1) return "not-ancestor";
  return "unknown-commit";
}

/**
 * One read of one endpoint. Never throws: every way of not getting a commit
 * out of a 200 is UNREADABLE, with a short `detail` that never includes the
 * body. Redirects are not followed.
 *
 * @returns {Promise<{ observed: string | null | typeof UNREADABLE, detail: string }>}
 */
export async function readEndpoint(
  url,
  { fetch: fetchImpl = fetch, timeoutMs = READ_TIMEOUT_MS } = {},
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { redirect: "manual", signal: controller.signal });
    if (response.status !== 200) return { observed: UNREADABLE, detail: `HTTP ${response.status}` };
    const observed = readCommit(await response.text());
    return {
      observed,
      detail: observed === UNREADABLE ? "HTTP 200, no commit in the body" : "HTTP 200",
    };
  } catch {
    return {
      observed: UNREADABLE,
      detail: controller.signal.aborted ? "timed out" : "request failed",
    };
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shown = (observed) => (observed === UNREADABLE ? "unreadable" : String(observed));

/**
 * Read every endpoint until each has passed CONSECUTIVE_PASSES times in a row
 * or the deadline is reached.
 *
 * @param {object} input
 * @param {string} input.release
 * @param {Array<{ name: string, status: string, url: string }>} input.services
 * @returns {Promise<{ ok: boolean, failures: Array<{ name: string, status: string, observed: string, reason: string, detail: string }> }>}
 */
export async function compareUntilSettled({
  release,
  services,
  fetch: fetchImpl = fetch,
  isAncestor = gitIsAncestor,
  log = console.log,
}) {
  const startedAt = Date.now();
  const pending = new Map(
    services.map((service) => [service.name, { ...service, streak: 0, last: null }]),
  );
  for (;;) {
    const remaining = DEADLINE_MS - (Date.now() - startedAt);
    await Promise.all(
      [...pending.values()].map(async (service) => {
        const { observed, detail } = await readEndpoint(service.url, {
          fetch: fetchImpl,
          timeoutMs: Math.max(1, Math.min(READ_TIMEOUT_MS, remaining)),
        });
        const verdict = judge({ status: service.status, release, observed, isAncestor });
        service.streak = verdict.ok ? service.streak + 1 : 0;
        service.last = { observed: shown(observed), reason: verdict.reason, detail };
        const outcome = verdict.ok
          ? `pass (${verdict.reason}, ${service.streak}/${CONSECUTIVE_PASSES})`
          : `fail (${verdict.reason})`;
        log(
          `${service.name}: ${service.status}, endpoint commit ${shown(observed)} [${detail}] — ${outcome}`,
        );
      }),
    );
    for (const service of [...pending.values()]) {
      if (service.streak >= CONSECUTIVE_PASSES) pending.delete(service.name);
    }
    if (pending.size === 0) return { ok: true, failures: [] };
    // The deadline is checked on both sides of the pause, so no round starts
    // at or after it.
    const left = DEADLINE_MS - (Date.now() - startedAt);
    if (left > 0) await sleep(Math.min(POLL_INTERVAL_MS, left));
    if (Date.now() - startedAt >= DEADLINE_MS) {
      return {
        ok: false,
        failures: [...pending.values()].map(({ name, status, streak, last }) => ({
          name,
          status,
          ...last,
          // A service still passing at the deadline never failed its last
          // read; what it lacks is the run of passes.
          reason: streak > 0 ? "unsettled" : last.reason,
        })),
      };
    }
  }
}

/** `a=1 b=2` → Map. Tokens without a name or a value, and repeats, are input errors. */
export function parsePairs(text, label) {
  const pairs = new Map();
  for (const token of (text ?? "").split(/\s+/).filter(Boolean)) {
    const at = token.indexOf("=");
    const name = token.slice(0, at);
    const value = token.slice(at + 1);
    if (at <= 0 || value === "" || pairs.has(name)) {
      throw new InputError(
        `${label}: malformed entry '${token}' (want name=value, each name once)`,
      );
    }
    pairs.set(name, value);
  }
  if (pairs.size === 0) throw new InputError(`${label} is empty`);
  return pairs;
}

/**
 * The CLI. Reads RELEASE_SHA, DEPLOY_STATUSES (`backend=SUCCESS worker=SKIPPED …`)
 * and DEPLOYED_COMMIT_ENDPOINTS (`backend=<url> …`) from `env`.
 *
 * @returns {Promise<0 | 1 | 2>}
 */
export async function main({
  env = process.env,
  fetch: fetchImpl = fetch,
  isAncestor = gitIsAncestor,
  log = console.log,
  error = console.error,
} = {}) {
  let release;
  let services;
  let recordOnly;
  try {
    release = env.RELEASE_SHA ?? "";
    if (!SHA.test(release)) {
      throw new InputError("RELEASE_SHA must be a full 40-character lowercase SHA");
    }
    const statuses = parsePairs(env.DEPLOY_STATUSES, "DEPLOY_STATUSES");
    const endpoints = parsePairs(env.DEPLOYED_COMMIT_ENDPOINTS, "DEPLOYED_COMMIT_ENDPOINTS");
    services = [...endpoints].map(([name, url]) => {
      const status = statuses.get(name);
      if (status === undefined) throw new InputError(`DEPLOY_STATUSES has no entry for '${name}'`);
      if (!STATUSES.has(status)) {
        throw new InputError(
          `DEPLOY_STATUSES: '${name}' must be SUCCESS or SKIPPED, got '${status}'`,
        );
      }
      if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
        throw new InputError(`DEPLOYED_COMMIT_ENDPOINTS: '${name}' is not an http(s) URL`);
      }
      return { name, status, url };
    });
    recordOnly = [...statuses].filter(([name]) => !endpoints.has(name));
  } catch (cause) {
    if (!(cause instanceof InputError)) throw cause;
    error(`::error::smoke-deployed-commit: ${cause.message} — nothing was compared.`);
    return 2;
  }

  log(`release commit: ${release}`);
  for (const [name, status] of recordOnly) {
    log(`${name}: ${status} — record only (no public endpoint to read)`);
  }
  const { ok, failures } = await compareUntilSettled({
    release,
    services,
    fetch: fetchImpl,
    isAncestor,
    log,
  });
  if (ok) {
    log(`every endpoint named an acceptable commit ${CONSECUTIVE_PASSES} times in a row.`);
    return 0;
  }
  for (const { name, status, observed, reason, detail } of failures) {
    error(
      `::error::${name}: Railway recorded ${status} for release ${release}, but the endpoint named ${observed} [${detail}] — ${reason} after ${DEADLINE_MS / 1000}s.`,
    );
  }
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
