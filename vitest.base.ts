import { readFileSync } from "node:fs";
import { relative } from "node:path";

/**
 * The two spellings by which a unit-lane test file declares what kind of
 * time it spends, read from its raw source by the sequencer below and pinned
 * against the same spellings where they are already read: the budget walk
 * (`apps/backend/src/testing/quality-cli-budget.test.ts`) recognises a
 * tsx-spawning table by `SPAWN_MARKER`, and only a case that waits on real
 * time runs concurrently (ADR-0178 covers the four cases that waited
 * together). A concurrent table is a real-time table. The sequencer reads
 * both markers from the raw source, including comments, just as the budget
 * walk does. It looks for the member-access form
 * `test.concurrent` / `it.concurrent` / `describe.concurrent`, and the
 * `resolve("tsx")` call. A concurrent table written through the options
 * object (`{ concurrent: true }`) or a spawn written another way is outside
 * both, and is the stated residue, not a third spelling.
 */
export const SPAWN_MARKER = 'resolve("tsx")';
export const REAL_TIME_TABLE = /\b(?:test|it|describe)\.concurrent\b/;

/**
 * What vitest hands `sort`: the file, and the project it was collected for.
 */
type LaneSpec = {
  moduleId: string;
  project: {
    name: string;
    config: { isolate: boolean; sequence: { groupOrder: number } };
  };
};

/** What vitest constructs the sequencer with — the two reads `sort` needs. */
type LaneContext = {
  config: { root: string };
  cache: {
    getFileTestResults(key: string): { duration: number; failed: boolean } | undefined;
    getFileStats(key: string): { size: number } | undefined;
  };
};

/** 0 = real-time table (dispatched first), 1 = plain, 2 = tsx-spawning table (last). */
function laneRank(moduleId: string) {
  const source = readFileSync(moduleId, "utf8");
  if (REAL_TIME_TABLE.test(source)) return 0;
  return source.includes(SPAWN_MARKER) ? 2 : 1;
}

/**
 * The order a lane's files are dispatched in, shared by every unit lane. The
 * files are ranked by KIND, read once from each file's source: the real-time
 * tables first, the files that carry neither spelling next, the tsx-spawning
 * tables last; inside a rank vitest's own comparison stands (its results cache
 * when it knows both files, file size otherwise). What a file costs is a
 * property of the machine and is not declared here; what a file waits on is
 * a property of the file, and that is the whole input.
 *
 * ADR-0178 explains why the runner dispatches files by kind. On the runner
 * (4 vCPU, two forks), the number of tsx-spawning tables running together
 * determined how long the backend lane took. Its real-time table ran four
 * CLI children waiting on a 120 s deadline. With plain files on the other
 * fork, the four clocks read 0.0–1.5 s above the seed run (ADR-0227).
 * Size order put that table last and nearly alone, which kept the clocks but
 * left the lane `(total − network) ÷ 2 + network`; longest-first put every
 * spawning table at the head together and moved the clocks. Rank order starts
 * the real-time table at the head beside the plain files, which outlast it,
 * and lets the spawning tables overlap only each other at the tail — the
 * overlap they already had.
 *
 * vitest calls `new Sequencer(ctx)` once per run and then `sort`; it does not
 * require `BaseSequencer` as a base class and tests no `instanceof`, so this
 * file imports nothing from `vitest` (the root carries no vitest, and adding
 * one would enter turbo's global hash — docs/decisions/0062). `shard` is the
 * other half of that interface; no unit lane shards.
 */
export class LaneSequencer {
  private readonly ctx: LaneContext;

  constructor(ctx: LaneContext) {
    this.ctx = ctx;
  }

  async shard<T extends LaneSpec>(_files: T[]): Promise<T[]> {
    throw new Error("unit lanes do not shard (vitest.base.ts)");
  }

  async sort<T extends LaneSpec>(files: T[]): Promise<T[]> {
    const { cache, config } = this.ctx;
    const rank = new Map(files.map((spec) => [spec, laneRank(spec.moduleId)]));
    const key = (spec: T) => `${spec.project.name}:${relative(config.root, spec.moduleId)}`;
    return [...files].sort((a, b) => {
      // vitest's own front: group order, then project, then isolated first.
      const groupOrderDiff =
        a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder;
      if (groupOrderDiff !== 0) return groupOrderDiff;
      if (a.project.name !== b.project.name) return a.project.name < b.project.name ? -1 : 1;
      if (a.project.config.isolate && !b.project.config.isolate) return -1;
      if (!a.project.config.isolate && b.project.config.isolate) return 1;
      const rankDiff = (rank.get(a) ?? 1) - (rank.get(b) ?? 1);
      if (rankDiff !== 0) return rankDiff;
      // vitest's own back, unchanged: results when it has both, size otherwise.
      const aState = cache.getFileTestResults(key(a));
      const bState = cache.getFileTestResults(key(b));
      if (!aState || !bState) {
        const statsA = cache.getFileStats(key(a));
        const statsB = cache.getFileStats(key(b));
        if (!statsA || !statsB) return !statsA && statsB ? -1 : !statsB && statsA ? 1 : 0;
        return statsB.size - statsA.size;
      }
      if (aState.failed && !bState.failed) return -1;
      if (!aState.failed && bState.failed) return 1;
      return bState.duration - aState.duration;
    });
  }
}

/**
 * The extra arguments a lane's forks are started with on one engine line.
 * V8 13.6 (Node 24) kills a fork with SIGSEGV inside a mark-compact that
 * interrupts entry into baseline (Sparkplug) code; V8 12.4 (Node 22, the pin
 * CI runs) and 14.6 (Node 26) do not, and 13.6 without Sparkplug does not
 * either (see the Sparkplug measurements in ADR-0178). The condition is the
 * engine's version string, not Node's major, so it lifts itself when a Node
 * release carries another V8 line.
 *
 * Not part of `unitLaneDefaults`: the crash was measured in the backend lane
 * only, and that lane alone passes `process.versions.v8` here.
 */
export function forkEngineArgs(v8Version: string): string[] {
  return v8Version.startsWith("13.6.") ? ["--no-sparkplug"] : [];
}

/**
 * The pool one lane gets under `turbo run test`. The cap is not uniform
 * because the lanes are not: `@matchwire/web` alone carries ~350 files and is
 * the whole critical path — every other lane is done inside a minute, after
 * which web ran on for two more on two forks while eight cores idled. Widening
 * web INSIDE the fan-out does not help (measured: 200s at 6 forks, 203s at 2 —
 * the machine is saturated by the siblings either way), so the root `test`
 * script runs the fan-out WITHOUT web first and then web on its own, and this
 * function leaves web at vitest's full width for that second run (measured
 * standalone: 92s at full width, 191s at 2 forks). A direct
 * `turbo run test` with web inside the fan-out therefore runs web uncapped —
 * the ADR-0178 shape `pnpm test` no longer takes.
 *
 * `npm_package_name` is set by `pnpm run` inside the task, after turbo's
 * strict-env filter, so it is readable exactly where this floor is spread.
 */
function fanOutWorkers() {
  return process.env.npm_package_name === "@matchwire/web" ? undefined : 2;
}

/**
 * The floor every unit lane starts from — the `test` script `pnpm check` runs,
 * one `vitest run` per package fanned out by turbo. Package configs spread
 * `unitLaneDefaults` into their own `test` block and add only their own scope
 * (`include`/`exclude`/`setupFiles`); `scripts/vitest-lane-floor.test.mjs`
 * fails a lane that skips it, or re-declares the floor locally. Sibling of
 * `tsconfig.base.json`. See docs/decisions/0178.
 *
 * The order a lane's files are dispatched in is the floor's too, through the
 * `LaneSequencer` above: by kind, never by a declared weight or a file list,
 * and inside a kind by vitest's own comparison — its results cache
 * (`<lane>/node_modules/.vite/vitest/<hash>/results.json`, written by every
 * run) when it knows both files, file size otherwise. A laptop has the cache
 * after its first run; the runner builds `node_modules` fresh and has none,
 * so it falls back to file size. ADR-0178 explains why the runner dropped
 * the cache between `check` runs. Longest-first dispatch made several
 * spawning tables compete with the real-time cases.
 * A lane whose files carry neither spelling keeps exactly the order it had.
 *
 * The integration lanes (ADR-0056) are deliberately NOT wired here: they carry
 * a decided 30s budget of their own for real Postgres round-trips.
 */
export const unitLaneDefaults = {
  /**
   * Vitest sizes a pool from the whole machine (`availableParallelism() - 1`),
   * which is right for the only run on the box and wrong under `turbo run
   * test`: 18 lanes then ask for ~160 forks on 10 cores and the machine
   * thrashes. `TURBO_HASH` is set in every turbo task's environment and
   * nowhere else, so this caps the pool exactly when a lane is one of many and
   * leaves a standalone `pnpm --filter … test` (and watch mode) at full width.
   *
   * Measured on a 10-core laptop, `turbo run test --force`: 285.9s uncapped
   * versus 213.7s capped — the cap is 25% FASTER, because the cost it removes
   * is contention, not work. Standalone it is a real loss (`@matchwire/db`
   * 22.9s → 51.0s), which is why it is conditional rather than unconditional.
   *
   * If turbo ever stops setting `TURBO_HASH` this silently reverts to the
   * uncapped pool — slower and contended, but still green under the timeout
   * budget below, which is sized to survive exactly that.
   */
  maxWorkers: process.env.TURBO_HASH ? fanOutWorkers() : undefined,

  /**
   * Vitest's 5s default was inherited, never decided, and it is a wall-clock
   * budget spent on a machine turbo is sharing between lanes. These lanes
   * assert correctness, never latency, and ADR-0045 makes fast-check
   * properties the default shape — a property costs whatever its `numRuns`
   * costs. Five lanes had already been caught by the 5s wall under `pnpm
   * check`.
   *
   * 30s, not 20s: the contention stretch is not uniform. The worked db
   * property runs 1.1s idle and 5.6s under the fan-out (5×), but the mcp
   * memoization test runs 0.58s idle and blew past 20s in the same run (>34×)
   * — the tail is set by memory pressure, not by a tidy queueing factor. 30s
   * is the integration lanes' decided figure and it covers the uncapped
   * fallback above. A genuine hang still fails, 25s sooner than never.
   *
   * It bounds test BODIES only. A sweep that reads the real source tree does
   * its walk and reads at module scope, never in a body, and a test whose body
   * would be the first to load a large `node_modules` graph loads it once at
   * the top of the test file — the wait of a first `open()` is not provisioned
   * here (see ADR-0178 on reading files and loading modules at module scope).
   */
  testTimeout: 30_000,

  /** Real-time tables first, tsx-spawning tables last, vitest's own order within. */
  sequence: { sequencer: LaneSequencer },
} as const;
