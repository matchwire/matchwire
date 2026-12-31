import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LaneSequencer, REAL_TIME_TABLE, SPAWN_MARKER, unitLaneDefaults } from "../vitest.base.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const root = mkdtempSync(join(tmpdir(), "mw-lane-sequencer-"));
after(() => rmSync(root, { recursive: true, force: true }));

type Spec = {
  moduleId: string;
  project: { name: string; config: { isolate: boolean; sequence: { groupOrder: number } } };
};
type FileResult = { duration: number; failed: boolean };

/** Writes `body` under `root` and returns the spec vitest would hand `sort`. */
function plant(name: string, body: string, project = "lane"): Spec {
  const moduleId = join(root, name);
  writeFileSync(moduleId, body);
  return {
    moduleId,
    project: { name: project, config: { isolate: true, sequence: { groupOrder: 0 } } },
  };
}

/** A context whose cache answers from the maps, keyed the way vitest keys them. */
function context(stats: Map<Spec, number> = new Map(), results: Map<Spec, FileResult> = new Map()) {
  const byKey = <V>(entries: Map<Spec, V>) =>
    new Map(
      [...entries].map(([spec, value]) => [
        `${spec.project.name}:${spec.moduleId.slice(root.length + 1)}`,
        value,
      ]),
    );
  const sizes = byKey(stats);
  const states = byKey(results);
  return {
    config: { root },
    cache: {
      getFileTestResults: (key: string) => states.get(key),
      getFileStats: (key: string) => {
        const size = sizes.get(key);
        return size === undefined ? undefined : { size };
      },
    },
  };
}

const names = (specs: Spec[]) => specs.map((spec) => spec.moduleId.slice(root.length + 1));

// The three kinds, with the sizes arranged AGAINST the rank: size order alone
// would dispatch the spawning table first and the real-time table last.
const realTime = plant("real-time.test.ts", "test.concurrent.each(cases)('x', run);\n");
const plain = plant("plain.test.ts", "test('x', () => {});\n".repeat(40));
const spawning = plant("spawning.test.ts", `spawn(resolve("tsx"), []);\n`.repeat(80));
const sizes = new Map([
  [realTime, 100],
  [plain, 800],
  [spawning, 1_600],
]);

test("the floor dispatches through the sequencer", () => {
  assert.equal(unitLaneDefaults.sequence.sequencer, LaneSequencer);
});

test("(a) real-time tables first, plain files next, tsx-spawning tables last, whatever the input order", async () => {
  const sequencer = new LaneSequencer(context(sizes));
  for (const input of [
    [spawning, plain, realTime],
    [plain, spawning, realTime],
    [realTime, spawning, plain],
  ]) {
    assert.deepEqual(names(await sequencer.sort(input)), [
      "real-time.test.ts",
      "plain.test.ts",
      "spawning.test.ts",
    ]);
  }
});

test("(b) inside a kind, vitest's comparison: size descending without results on both sides", async () => {
  const small = plant("small.test.ts", "test('a', () => {});\n");
  const large = plant("large.test.ts", "test('b', () => {});\n".repeat(10));
  const stats = new Map([
    [small, 20],
    [large, 200],
  ]);
  // Only one side known: still the size path.
  const results = new Map([[small, { duration: 9_000, failed: false }]]);
  const sequencer = new LaneSequencer(context(stats, results));
  assert.deepEqual(names(await sequencer.sort([small, large])), ["large.test.ts", "small.test.ts"]);
  assert.deepEqual(names(await sequencer.sort([large, small])), ["large.test.ts", "small.test.ts"]);
});

test("(b) inside a kind, vitest's comparison: failed first, then longer first, when both have results", async () => {
  const quick = plant("quick.test.ts", "test('a', () => {});\n");
  const slow = plant("slow.test.ts", "test('b', () => {});\n");
  const red = plant("red.test.ts", "test('c', () => {});\n");
  const stats = new Map([
    [quick, 900],
    [slow, 300],
    [red, 100],
  ]);
  const results = new Map([
    [quick, { duration: 100, failed: false }],
    [slow, { duration: 5_000, failed: false }],
    [red, { duration: 50, failed: true }],
  ]);
  const sequencer = new LaneSequencer(context(stats, results));
  assert.deepEqual(names(await sequencer.sort([quick, slow, red])), [
    "red.test.ts",
    "slow.test.ts",
    "quick.test.ts",
  ]);
});

test("(b) inside a kind, vitest's comparison: a file without stats runs first", async () => {
  const known = plant("known.test.ts", "test('a', () => {});\n");
  const unknown = plant("unknown.test.ts", "test('b', () => {});\n");
  const sequencer = new LaneSequencer(context(new Map([[known, 5_000]])));
  assert.deepEqual(names(await sequencer.sort([known, unknown])), [
    "unknown.test.ts",
    "known.test.ts",
  ]);
});

test("(c) vitest's front stands: a project's name outranks the kind", async () => {
  const spawningInA = plant("a-spawning.test.ts", `spawn(resolve("tsx"), []);\n`, "a");
  const realTimeInB = plant("b-real-time.test.ts", "it.concurrent('x', run);\n", "b");
  const sequencer = new LaneSequencer(
    context(
      new Map([
        [spawningInA, 10],
        [realTimeInB, 10],
      ]),
    ),
  );
  assert.deepEqual(names(await sequencer.sort([realTimeInB, spawningInA])), [
    "a-spawning.test.ts",
    "b-real-time.test.ts",
  ]);
});

test("(d) no unit lane shards", async () => {
  const sequencer = new LaneSequencer(context());
  await assert.rejects(sequencer.shard([realTime]), /do not shard/);
});

test("(e) the real-time spelling is a concurrent test, suite or table, not the word", () => {
  for (const hit of [
    "describe.concurrent('s', () => {})",
    "it.concurrent('x', run)",
    "test.concurrent.each(cases)",
  ]) {
    assert.ok(REAL_TIME_TABLE.test(hit), hit);
  }
  for (const miss of [
    "job?.concurrent",
    "const concurrent = 4",
    "attest.concurrent",
    "test.concurrently()",
  ]) {
    assert.ok(!REAL_TIME_TABLE.test(miss), miss);
  }
  assert.equal(SPAWN_MARKER, 'resolve("tsx")');
});

/**
 * The lines `LaneSequencer.sort` hand-copied from vitest's `BaseSequencer`,
 * spelled as vitest's own dist spells them (the class renames `a`/`b`'s
 * context reads, so the copy's side is pinned by (b) on behaviour and this
 * side on text). One entry per copied line, in the order the class keeps
 * them; a spelling vitest no longer prints is the signal, so none is loosened
 * to a pattern — a reformatted dist is answered by re-reading the class once.
 */
const COPIED_FROM_BASE_SEQUENCER = [
  // vitest's own front, kept ahead of the kind rank: group order, project, isolated first
  "a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder",
  "a.project.name < b.project.name ? -1 : 1",
  "a.project.config.isolate && !b.project.config.isolate",
  // the key both caches are read by
  "`${a.project.name}:${relative(this.ctx.config.root, a.moduleId)}`",
  // the two cache reads and the shapes they answer with
  "cache.getFileTestResults(keyA)",
  "cache.getFileStats(keyA)",
  // a file without stats first, then size descending
  "return !statsA && statsB ? -1 : !statsB && statsA ? 1 : 0;",
  "return statsB.size - statsA.size;",
  // failed first, then the longer first
  "if (aState.failed && !bState.failed) return -1;",
  "return bState.duration - aState.duration;",
  // the interface the class is written to: taken as a class, constructed with ctx, sort called
  "const Sequencer = ctx.config.sequence.sequencer;",
  "new Sequencer(ctx)",
  "await sequencer.sort(specs)",
] as const;

type Chunk = { text: string };

/** The copied spellings no chunk of the dist prints. */
function missingSpellings(spellings: readonly string[], chunks: readonly Chunk[]) {
  return spellings.filter((spelling) => !chunks.some((chunk) => chunk.text.includes(spelling)));
}

/** The red's wording: who copied, from which vitest, where it was looked for, what is gone. */
function driftMessage(version: string, chunksDir: string, missing: readonly string[]) {
  const gone = missing.map((spelling) => JSON.stringify(spelling)).join(", ");
  return (
    `LaneSequencer (vitest.base.ts) hand-copies the comparison of vitest ${version}'s BaseSequencer; ` +
    `not found in ${chunksDir}: ${gone} — vitest's sequencer comparison changed: re-read LaneSequencer`
  );
}

// Resolved through the backend lane, the lane the class's order was measured
// in; the strict catalog holds every lane to one vitest. Read at module scope,
// as a sweep over a dependency tree is (ADR-0178).
const lane = createRequire(join(REPO_ROOT, "apps/backend/package.json"));
const manifestPath = lane.resolve("vitest/package.json");
const installedVitest: string = JSON.parse(readFileSync(manifestPath, "utf8")).version;
const chunksDir = join(dirname(manifestPath), "dist", "chunks");
const installedChunks: Chunk[] = readdirSync(chunksDir)
  .filter((name) => name.endsWith(".js"))
  .map((name) => ({ text: readFileSync(join(chunksDir, name), "utf8") }));

test("(f) every copied spelling is printed by the installed vitest's dist", () => {
  assert.ok(installedChunks.length > 0, `no chunks under ${chunksDir}`);
  const missing = missingSpellings(COPIED_FROM_BASE_SEQUENCER, installedChunks);
  assert.deepEqual(missing, [], driftMessage(installedVitest, chunksDir, missing));
});
