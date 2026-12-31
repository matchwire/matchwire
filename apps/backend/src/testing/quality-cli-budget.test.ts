import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// Each CLI launch loads the TypeScript import graph. Count launches independently of machine
// speed.

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(SRC, "..", "..", "..");

/** What a tsx spawn site looks like in these files; read from the raw source. */
const SPAWN_MARKER = 'resolve("tsx")';

// The sequencer identifies timer cases by these concurrent forms.
const REAL_TIME_TABLE = /\b(?:test|it|describe)\.concurrent\b/;

/**
 * The real-time tables of this lane: none today. A new concurrent table is
 * added here, and it is a spawning table too (the sequencer's first rank is
 * the file that must not share the head of the lane with the other spawning
 * tables).
 */
const KNOWN_REAL_TIME_FILES: string[] = [];

/** Unit lane only: `*.integration.test.ts` keeps the integration lane's own budget. */
const UNIT_TEST_FILE = /(?<!\.integration)\.test\.ts$/;

const TEST_BUDGET = "CLI_TEST_TIMEOUT_MS";
const CHILD_BUDGET = "CLI_CHILD_TIMEOUT_MS";

/** The files known to spawn the CLI today; the walk must reach every one of them. */
const KNOWN_SPAWNING_FILES = [
  "quality-actor-owner.test.ts",
  "quality-record-cli.test.ts",
  "quality-write-cleanup.test.ts",
  "quality-write-cli.test.ts",
  "quality-write-restore-unread.test.ts",
  "quality-write-scope.test.ts",
  "quality-write-source-read.test.ts",
  "quality-write-upgrade.test.ts",
];

/**
 * Files whose fixture may read the real clock, and how many times: none today.
 * A real-time table reads it once and derives every other instant from that
 * read, so the test and the CLI (whose `Date.now` the fixture pins to a clock
 * file) see one moment;
 * `Date.now()` outside an embedded script string is the escape.
 */
const REAL_CLOCK_READS: Record<string, number> = {};

/** Blanks out string and comment CONTENT, preserving offsets and line breaks. */
function sanitize(source: string) {
  let out = "";
  let index = 0;
  const blank = (character: string) => (character === "\n" ? "\n" : " ");
  while (index < source.length) {
    const here = source[index];
    const next = source[index + 1];
    if (here === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") out += blank(source[index++]!);
      continue;
    }
    if (here === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      const stop = close === -1 ? source.length : close + 2;
      while (index < stop) out += blank(source[index++]!);
      continue;
    }
    if (here === '"' || here === "'" || here === "`") {
      out += " ";
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") {
          out += "  ";
          index += 2;
          continue;
        }
        const closing = source[index] === here;
        out += blank(source[index]!);
        index += 1;
        if (closing) break;
      }
      continue;
    }
    out += here;
    index += 1;
  }
  return out;
}

/** Argument text of the call whose `(` sits at `open`, paren-balanced. */
function callArgumentText(source: string, open: number) {
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    const here = source[index];
    if (here === "(" || here === "[" || here === "{") depth += 1;
    else if (here === ")" || here === "]" || here === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  return null;
}

/**
 * The last top-level argument of each `it(`/`test(` call. A modifier that
 * takes its own call — `test.each([...])(`, `it.skipIf(cond)(` — returns the
 * test function, so when a balanced call is followed by another `(` the second
 * call is the test; the table's own parentheses are no obstacle that way.
 */
function lastTestArguments(source: string) {
  const found: string[] = [];
  for (const match of source.matchAll(/\b(?:it|test)(?:\.\w+)*\s*\(/g)) {
    let open = match.index + match[0].length - 1;
    let text = callArgumentText(source, open);
    if (text === null) continue;
    const after = source.slice(open + text.length + 2).match(/^\s*\(/);
    if (after) {
      open = open + text.length + 1 + after[0].length;
      text = callArgumentText(source, open);
      if (text === null) continue;
    }
    const args: string[] = [];
    let depth = 0;
    let start = 0;
    for (let index = 0; index < text.length; index++) {
      const here = text[index];
      if (here === "(" || here === "[" || here === "{") depth += 1;
      else if (here === ")" || here === "]" || here === "}") depth -= 1;
      else if (here === "," && depth === 0) {
        args.push(text.slice(start, index).trim());
        start = index + 1;
      }
    }
    args.push(text.slice(start).trim());
    if (args.at(-1) === "") args.pop();
    found.push(args.at(-1) ?? "");
  }
  return found;
}

/**
 * The file-local constant's value, or null when it is not declared exactly
 * once — a second `const` of the same name in an inner scope would shadow the
 * one read here and hand the spawn another number.
 */
function declared(source: string, name: string) {
  const declarations = [...source.matchAll(new RegExp(`\\bconst ${name}\\b`, "g"))];
  const literal = new RegExp(`\\bconst ${name} = (\\d[\\d_]*);`).exec(source)?.[1];
  return declarations.length !== 1 || literal === undefined
    ? null
    : Number(literal.replaceAll("_", ""));
}

const spawningFiles = readdirSync(SRC, { withFileTypes: true })
  .filter((entry) => entry.isFile() && UNIT_TEST_FILE.test(entry.name))
  .map((entry) => ({
    name: entry.name,
    raw: readFileSync(join(SRC, entry.name), "utf8"),
  }))
  .filter((file) => file.raw.includes(SPAWN_MARKER))
  .map((file) => ({ ...file, source: sanitize(file.raw) }))
  .sort((a, b) => a.name.localeCompare(b.name));

const laneBase = readFileSync(join(REPO_ROOT, "vitest.base.ts"), "utf8");

/**
 * The floor every unit lane spreads, read from the export itself rather than
 * from the file's text, so a second `testTimeout:` elsewhere in the base
 * cannot stand in for it. A computed specifier: the root base lies outside
 * this package's `rootDir`.
 */
const floorMs = Number(
  (await import(pathToFileURL(join(REPO_ROOT, "vitest.base.ts")).href)).unitLaneDefaults
    .testTimeout,
);

/** Every unit test file of the lane, `testing/` included, lane-relative. */
const laneTestFiles = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && UNIT_TEST_FILE.test(entry.name))
  .map((entry) => ({
    name: join(entry.parentPath, entry.name).slice(SRC.length + 1),
    raw: readFileSync(join(entry.parentPath, entry.name), "utf8"),
  }))
  .sort((a, b) => a.name.localeCompare(b.name));

describe("unit tests that spawn the tsx CLI", () => {
  it("are reached by the walk", () => {
    expect(spawningFiles.map((file) => file.name)).toEqual(
      expect.arrayContaining(KNOWN_SPAWNING_FILES),
    );
    expect(Number.isFinite(floorMs) && floorMs > 0).toBe(true);
  });

  it("declare one pair of budgets, the child's below the test's and both above the floor", () => {
    const budgets = spawningFiles.map((file) => ({
      name: file.name,
      test: declared(file.source, TEST_BUDGET),
      child: declared(file.source, CHILD_BUDGET),
    }));
    for (const budget of budgets) {
      expect(budget.test, `${budget.name}: const ${TEST_BUDGET} = <ms>;`).not.toBeNull();
      expect(budget.child, `${budget.name}: const ${CHILD_BUDGET} = <ms>;`).not.toBeNull();
      expect(budget.child!, `${budget.name}: the child must die before the test does`).toBeLessThan(
        budget.test!,
      );
      expect(budget.child!, `${budget.name}: a kill under the floor is no budget`).toBeGreaterThan(
        floorMs,
      );
    }
    // One decision, copied per file: a pair that drifts in one file is the
    // per-test divergence the lane floor exists to end.
    expect(new Set(budgets.map((budget) => `${budget.test}/${budget.child}`)).size).toBe(1);
  });

  it("kill every child through the child budget, never a literal", () => {
    const lineOf = (source: string, index: number) => source.slice(0, index).split("\n").length;
    const sites = spawningFiles.flatMap((file) => [
      // The property as written: `timeout: <value>`, outside strings and comments.
      ...[...file.source.matchAll(/\btimeout\s*:\s*([^,}\n]+)/g)].map((match) => ({
        name: file.name,
        line: lineOf(file.source, match.index),
        value: match[1]!.trim(),
      })),
      // The same word reaching an option any other way: the shorthand
      // `{ timeout }`, a local named `timeout`, `AbortSignal.timeout(ms)`.
      ...[...file.source.matchAll(/(?<![\w$])timeout(?![\w$])(?!\s*:)/g)].map((match) => ({
        name: file.name,
        line: lineOf(file.source, match.index),
        value: "timeout (not as a plain property)",
      })),
      // A quoted or computed key hides inside a string, so read the raw source.
      ...[...file.raw.matchAll(/["'`]timeout["'`]\s*\]?\s*:/g)].map((match) => ({
        name: file.name,
        line: lineOf(file.raw, match.index),
        value: match[0],
      })),
    ]);
    expect(sites.length).toBeGreaterThanOrEqual(KNOWN_SPAWNING_FILES.length);
    expect(
      sites
        .filter((site) => site.value !== CHILD_BUDGET)
        .map((site) => `${site.name}:${site.line} → ${site.value}`),
    ).toEqual([]);
  });

  // Per file, not per test: which `it` spawns is a reading of its body and its
  // helpers, not a scan, so a spawning test left without the budget beside a
  // budgeted one that does not spawn passes here — the residue is stated, and
  // the nine files were read when this walk was written and extended.
  it("give a spawning test the test budget as its last argument", () => {
    const without = spawningFiles
      .filter((file) => !lastTestArguments(file.source).includes(TEST_BUDGET))
      .map((file) => file.name);
    expect(without).toEqual([]);
  });

  it("are told apart by the spellings the lane sequencer reads", () => {
    // The base's two spellings are this walk's, character for character: the
    // sequencer and the budget must agree on what a spawning table is, and
    // only a timer-bound table is concurrent.
    expect(/export const SPAWN_MARKER = '([^']*)';/.exec(laneBase)?.[1]).toBe(SPAWN_MARKER);
    expect(/export const REAL_TIME_TABLE = \/(.*)\/;/.exec(laneBase)?.[1]).toBe(
      REAL_TIME_TABLE.source,
    );
    expect(laneTestFiles.length).toBeGreaterThan(KNOWN_SPAWNING_FILES.length);
    expect(
      laneTestFiles.filter((file) => REAL_TIME_TABLE.test(file.raw)).map((file) => file.name),
    ).toEqual(KNOWN_REAL_TIME_FILES);
    for (const name of KNOWN_REAL_TIME_FILES) {
      expect(
        REAL_CLOCK_READS,
        `${name}: a real-time table declares its clock reads`,
      ).toHaveProperty(name);
      expect(laneTestFiles.find((file) => file.name === name)?.raw).toContain(SPAWN_MARKER);
    }
  });

  it("read the real clock only where the fixture declares one instant", () => {
    for (const [name, reads] of Object.entries(REAL_CLOCK_READS)) {
      const file = spawningFiles.find((candidate) => candidate.name === name);
      expect(file, `${name} no longer spawns the CLI; drop its row`).toBeDefined();
      expect(
        file!.source.match(/\bDate\.now\(/g) ?? [],
        `${name}: Date.now() outside a string`,
      ).toEqual([]);
      expect((file!.source.match(/\bnew Date\(\)/g) ?? []).length, `${name}: bare new Date()`).toBe(
        reads,
      );
    }
  });
});
