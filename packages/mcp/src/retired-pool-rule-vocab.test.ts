import { planningDocuments } from "./testing/plan-documents";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

/**
 * Talent-pool auto rules are RETIRED and must not come back (ADR-0141,
 * resolving ADR-0134's open tension (1)): the standing employer-composed
 * query over the market went with no successor — pools are the human's own
 * shelf of manual adds plus the watchlist. No app/package source may
 * reintroduce the retired rule-execution MCP tool name, and no PRD or
 * ACTIVE spec may plan the rule lane back in as prose. The words the lane's
 * stored state went by (its member-source value, its column, its MCP
 * boolean — all dropped by migration 0197) survive only in archived specs
 * and the retirement's own prose, name history rather than a surface, and
 * must never trip this sweep.
 * DB-free repo sweep, runs under `pnpm test` (the PR gate), following the
 * retired-search/outreach/listing-vocab posture — `specs/archive/` is
 * frozen history and stays outside the sweep.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself.
const POOL_RULE = "talent_pool" + "_rule";

/** The retired surface's wire vocabulary (the tool-surface ban's twin, for source text). */
const RETIRED_TOOL_NAMES = [`apply_${POOL_RULE}`];

/**
 * Prose tokens for planning documents: the retired lane by the names it went
 * by in Japanese planning prose. The stored state's own words (`rule` as a
 * member source, its column name, its MCP boolean, from preferences) are deliberately
 * NOT banned: archived specs and the retirement's own prose use them to say
 * what went, and none of them identifies the retired surface; only the
 * lane's own names do.
 */
const PROSE_TOKENS = ["自動追加" + "ルール", "プール自動" + "ルール"];

function isInsideLongerIdentifier(
  before: string | undefined,
  wordChar: RegExp,
  after: string | undefined,
) {
  return (
    (before !== undefined && wordChar.test(before)) || (after !== undefined && wordChar.test(after))
  );
}

/**
 * Whole-identifier match only: the retired name needs a word boundary on
 * BOTH sides, so it never fires inside a longer identifier that merely
 * contains it. The name shares its `talent_pool` fragment with the SURVIVING
 * pool vocabulary (member tools, list reads), so the ban is by exact name
 * and never by fragment — the anti-vacuity case below names the survivors.
 */
function hasRetiredToolName(text: string): boolean {
  for (const name of RETIRED_TOOL_NAMES) {
    for (const match of text.matchAll(new RegExp(name, "g"))) {
      const before = text[match.index - 1];
      const after = text[match.index + name.length];
      const wordChar = /[A-Za-z0-9_$]/;
      if (isInsideLongerIdentifier(before, wordChar, after)) continue;
      return true;
    }
  }
  return false;
}

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (GENERATED.directories.has(entry.name)) continue;
      files.push(...sourceFiles(full));
    } else if (
      entry.isFile() &&
      !GENERATED.files.has(entry.name) &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
    ) {
      files.push(full);
    }
  }
  return files;
}

// A repo-wide scan costs more than an ordinary test, so this sweep declares a
// budget above the shared floor (docs/decisions/0178). File-local because the
// floor's drift guard resolves an identifier only through a same-file `const`.
const SWEEP_TIMEOUT_MS = 60_000;

// Read during collection so filesystem latency stays outside each test's timeout.
const REAL_SOURCE_TEXT = new Map<string, string>();
for (const root of ["apps", "packages"].map((top) => join(repoRoot, top))) {
  for (const file of sourceFiles(root)) REAL_SOURCE_TEXT.set(file, readFileSync(file, "utf8"));
}

function expectEmbeddedNamesSpared() {
  expect(hasRetiredToolName(`x_apply_${POOL_RULE} is a different symbol`)).toBe(false);
  expect(hasRetiredToolName(`apply_${POOL_RULE}_v2 is a different symbol`)).toBe(false);
  expect(hasRetiredToolName(`apply_${POOL_RULE}s is a different symbol`)).toBe(false);
}

function expectRealBannedFragments() {
  expect(RETIRED_TOOL_NAMES[0]).toBe(
    String.fromCharCode(
      97,
      112,
      112,
      108,
      121,
      95,
      116,
      97,
      108,
      101,
      110,
      116,
      95,
      112,
      111,
      111,
      108,
      95,
      114,
      117,
      108,
      101,
    ),
  );
  for (const token of PROSE_TOKENS) {
    expect(`前置き${token}後置き`.includes(token)).toBe(true);
  }
  expect(PROSE_TOKENS).toContain("自動追加ルール");
  expect(PROSE_TOKENS).toContain("プール自動ルール");
}

describe("retired pool-rule vocabulary (ADR-0141)", () => {
  it(
    "no app/package source reintroduces the retired rule-execution tool name",
    () => {
      const offenders: string[] = [];
      let scanned = 0;
      for (const [file, text] of REAL_SOURCE_TEXT) {
        if (file === guardFile) continue;
        scanned += 1;
        if (hasRetiredToolName(text)) {
          offenders.push(relative(repoRoot, file));
        }
      }
      // A broken walk would pass an empty sweep: pin the scope, not just the result.
      expect(scanned).toBeGreaterThan(500);
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "no file under prd/ or at the root of specs/ plans the auto-add rule lane back in as prose",
    () => {
      const documents = planningDocuments(repoRoot);
      expect(documents.some((file) => file.includes(join("specs", "archive")))).toBe(false);
      const offenders: string[] = [];
      for (const file of documents) {
        const text = readFileSync(file, "utf8");
        if (hasRetiredToolName(text) || PROSE_TOKENS.some((token) => text.includes(token))) {
          offenders.push(relative(repoRoot, file));
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it("the matcher catches the retired name and spares the surviving pool vocabulary", () => {
    expect(hasRetiredToolName(`call apply_${POOL_RULE} first`)).toBe(true);
    // The surviving shelf lane shares the talent_pool fragment (or the words
    // archived prose uses for what went) with the retired name and must stay
    // clean.
    expect(hasRetiredToolName("add_talent_pool_member stays")).toBe(false);
    expect(hasRetiredToolName("remove_talent_pool_member stays")).toBe(false);
    expect(hasRetiredToolName("list_talent_pools stays")).toBe(false);
    expect(hasRetiredToolName("hasRule and auto_rule went with migration 0197")).toBe(false);
    expect(hasRetiredToolName("source: 'rule' rows were normalised to manual")).toBe(false);
    // …and the word boundaries themselves: the retired name embedded in a
    // longer identifier is a different symbol, on either side.
    expectEmbeddedNamesSpared();
    // The banned fragments are assembled, so pin that they are the real
    // words — the tool name by code point (this guard must stay outside its
    // own grep surface), the Japanese pair as the searchable literals the
    // template style pins.
    expectRealBannedFragments();
  });
});
