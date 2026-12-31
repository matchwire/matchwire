// The environment a test gives the git it runs over a fixture repository
// (ADR-0220): `maintenance.auto=false`, carried as git's own GIT_CONFIG_COUNT /
// GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> triple so it reaches the test's
// own `git()`, the script it spawns and the real git that script runs. It
// does not cross into the other repository of a local push or fetch: git
// drops GIT_CONFIG_COUNT for the process it starts there. The one that
// matters is the `git-receive-pack` of a push, which ends by starting the
// same child in the repository pushed to.
//
// Why: `commit`, `fetch`, `merge`, `rebase` and `am` end by starting
// `git maintenance run --auto --quiet --detach`, and from git 2.54 its default
// strategy repacks a repository holding two loose objects under `objects/17/`
// in a detached process. A fixture's next commit then writes under a directory
// the repack is deleting (`unable to create temporary file: No such file or
// directory`), and the test's `rmSync` meets a directory still being written
// (`ENOTEMPTY`). With the setting no such child starts.
//
// Node built-ins only: this runs before any install.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const GIT_FIXTURE_CONFIG_KEY = "maintenance.auto";
export const GIT_FIXTURE_CONFIG_VALUE = "false";

function configCount(env) {
  const raw = env.GIT_CONFIG_COUNT;
  if (raw === undefined || raw === "") return 0;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`git-fixture-env: GIT_CONFIG_COUNT is ${JSON.stringify(raw)}, not a count`);
  }
  return Number(raw);
}

/** The value git would read for the key: the LAST pair naming it wins, as in git. */
function effectiveValue(env, count) {
  for (let index = count - 1; index >= 0; index -= 1) {
    if (env[`GIT_CONFIG_KEY_${index}`]?.toLowerCase() === GIT_FIXTURE_CONFIG_KEY) {
      return env[`GIT_CONFIG_VALUE_${index}`];
    }
  }
  return undefined;
}

/**
 * A copy of `env` under which git starts no automatic maintenance. The pair is
 * appended after the pairs already there, none of which is touched; an `env`
 * whose effective `maintenance.auto` is already `false` comes back as it is,
 * so applying this twice leaves one pair.
 */
export function gitFixtureEnv(env = process.env) {
  const count = configCount(env);
  if (effectiveValue(env, count) === GIT_FIXTURE_CONFIG_VALUE) return { ...env };
  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: GIT_FIXTURE_CONFIG_KEY,
    [`GIT_CONFIG_VALUE_${count}`]: GIT_FIXTURE_CONFIG_VALUE,
  };
}

/**
 * Every event git wrote under `dir`, the directory GIT_TRACE2_EVENT named (git
 * writes one file per process there). The instrument the suites read "no
 * maintenance child was started" with.
 */
export function readGitTraceEvents(dir) {
  return readdirSync(dir).flatMap((file) =>
    readFileSync(join(dir, file), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  );
}

/** The `child_start` events whose child is `git maintenance …`. */
export function maintenanceChildStarts(events) {
  return events.filter(
    (event) => event.event === "child_start" && (event.argv ?? []).includes("maintenance"),
  );
}

/** How many git processes in the trace were started with `subcommand` among their arguments. */
export function gitStarts(events, subcommand) {
  return events.filter(
    (event) => event.event === "start" && (event.argv ?? []).includes(subcommand),
  ).length;
}
