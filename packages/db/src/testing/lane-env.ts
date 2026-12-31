import { availableParallelism, loadavg } from "node:os";

/**
 * The variables every Vitest integration lane pins. All but
 * `MW_POOL_REENTRY_GUARD` are held empty (ADR-0125). A `.env` does not reach
 * the lanes through `just test-int` at all — the script leaves every name the
 * file assigns out of each lane's process — so this is the net for what is
 * left: a variable the shell exported, a bare `pnpm --filter <pkg> test:int`,
 * and CI, whose integration steps set a decoy for each entry held empty.
 * Each lane's config hands this object to Vitest's `test.env`, which writes
 * it over the worker's environment before a test file's modules are
 * evaluated. `test.env` can write an empty string but cannot make a variable
 * absent, so an entry belongs here only when its readers take empty as unset,
 * as the mail pair's do. A suite that needs one of them configured injects an
 * env object or sets the variable inside the file, and keeps the last word.
 *
 * The pair below is the mail transport. Configured, it turns sign-up into
 * "verify your email first" (no session cookie) and adds the email channel to
 * every notification's default set.
 *
 * `MW_POOL_REENTRY_GUARD` is the one switch the lanes hold ON: with it the
 * shared pool and `createTestDb`'s two pools refuse a connection asked for
 * from inside a transaction their handle opened on the same pool
 * (`PoolReentryError`). Nothing else sets it.
 *
 * Ships alone as `@matchwire/db/testing/lane-env` and imports no package: a
 * config loads it before any database exists.
 */
export const INTEGRATION_LANE_ENV = {
  MW_SMTP_URL: "",
  MW_SMTP_FROM: "",
  MW_POOL_REENTRY_GUARD: "1",
} as const;

/**
 * How many test files a lane runs at once (`maxWorkers`): three, and
 * Vitest's own width (one fewer than the cores, at least one) on a machine
 * where that is smaller. Three is the width the required checks run at on a
 * 4 vCPU runner. At Vitest's own width on a 10-core machine one lane starts
 * nine forks: it fills the machine by itself, every fork opens its own pools
 * on the one test server that all checkouts share, and nine files at a time
 * wait for the one lock that serializes migration replays (ADR-0056).
 */
export const INTEGRATION_LANE_WIDTH = Math.min(3, Math.max(availableParallelism() - 1, 1));

/**
 * The time limits of an integration lane on a machine with a free core for
 * every runnable process: thirty seconds for a test, sixty for a hook.
 */
export const INTEGRATION_TEST_TIMEOUT_MS = 30_000;
export const INTEGRATION_HOOK_TIMEOUT_MS = 60_000;

/** The largest factor a loaded machine stretches the limits by. */
const LANE_LOAD_FACTOR_CAP = 10;

/**
 * How many runnable processes wait for each core, rounded up and held between
 * one and ten. A time limit is wall-clock time, so on a machine where seven
 * processes wait for every core a test that needs five seconds of a core
 * takes thirty-five, and the limit reads the queue, not the test (ADR-0178).
 * `load` is the one-minute load average; both arguments are parameters so
 * that the unit test can state them.
 */
export function laneLoadFactor(load = loadavg()[0] ?? 0, cores = availableParallelism()): number {
  if (!Number.isFinite(load) || !Number.isFinite(cores) || cores < 1) return 1;
  return Math.min(LANE_LOAD_FACTOR_CAP, Math.max(1, Math.ceil(load / cores)));
}

/**
 * The limits a test file starts with: the lane's two limits times
 * `laneLoadFactor`. Each lane's `load-setup.ts` hands this to `vi.setConfig`
 * before the file's tests are collected, so every file reads the machine as it
 * is when that file starts, and a run that began on an idle machine is not
 * held to idle limits after three more sessions start theirs. A limit that a
 * test or a hook states itself is not stretched. A test that hangs still
 * fails; on a loaded machine it fails later.
 */
export function stretchedLaneTimeouts(factor = laneLoadFactor()): {
  testTimeout: number;
  hookTimeout: number;
} {
  return {
    testTimeout: INTEGRATION_TEST_TIMEOUT_MS * factor,
    hookTimeout: INTEGRATION_HOOK_TIMEOUT_MS * factor,
  };
}
