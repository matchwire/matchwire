import { planningDocuments } from "./testing/plan-documents";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

/**
 * The employer-facing candidate lists outside the three (per-job match
 * results, talent pools, the decision queue) are RETIRED and must not come
 * back (ADR-0139, completing ADR-0134's constitution): the pool-wide
 * open-to-work browse read and the rising-talent read went with no successor
 * and no merge into match results. No app/package source may reintroduce the
 * retired MCP tool-name vocabulary, and no PRD or ACTIVE spec may plan the
 * listing surfaces back in as prose. The open-to-work vocabulary itself
 * (`deriveOpenToWork`, `disclosedIntent`, the mobility facet predicates, the
 * candidate's own settings surface) is LIVE candidate intent (ADR-0084) and
 * must never trip this sweep. DB-free repo sweep, runs under `pnpm test`
 * (the PR gate), following the retired-search/outreach-vocab posture —
 * `specs/archive/` is frozen history and stays outside the sweep.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself.
const OTW_PERSONS = "open_to_work" + "_persons";
const RISING = "rising" + "_talent";

/** The retired surfaces' wire vocabulary (the tool-surface ban's twin, for source text). */
const RETIRED_TOOL_NAMES = [`list_${OTW_PERSONS}`, `list_${RISING}`];

/**
 * Prose tokens for planning documents: the retired listing lane by the names
 * it went by — the rising-intent list in both English spellings and in
 * Japanese. `open-to-work` / `openToWork` / 転職意欲 are deliberately NOT
 * banned: they are live candidate-intent vocabulary (ADR-0084) with legitimate
 * planning-document uses; only the full browse tool name identifies that
 * retired surface.
 */
const PROSE_TOKENS = ["rising" + " talent", "rising" + "-talent", "意欲" + "上昇"];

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
 * Whole-identifier match only: every retired name needs a word boundary on
 * BOTH sides, so a retired name never fires inside a longer identifier that
 * merely contains it. The browse name shares its `open_to_work` fragment with
 * the SURVIVING intent vocabulary, so the ban is by exact name and never by
 * fragment — the anti-vacuity case below names the survivors.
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
  expect(hasRetiredToolName(`x_list_${OTW_PERSONS} is a different symbol`)).toBe(false);
  expect(hasRetiredToolName(`list_${OTW_PERSONS}_v2 is a different symbol`)).toBe(false);
  expect(hasRetiredToolName(`list_${RISING}s is a different symbol`)).toBe(false);
}

function expectRealProseTokens() {
  for (const token of PROSE_TOKENS) {
    expect(`前置き${token}後置き`.includes(token)).toBe(true);
  }
  expect(PROSE_TOKENS[0]).toBe(
    String.fromCharCode(114, 105, 115, 105, 110, 103, 32, 116, 97, 108, 101, 110, 116),
  );
  expect(PROSE_TOKENS[1]).toBe(
    String.fromCharCode(114, 105, 115, 105, 110, 103, 45, 116, 97, 108, 101, 110, 116),
  );
  expect(PROSE_TOKENS).toContain("意欲上昇");
}

describe("retired employer-listing vocabulary (ADR-0139)", () => {
  it(
    "no app/package source reintroduces a retired candidate-list tool name",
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
    "no file under prd/ or at the root of specs/ plans an employer candidate-list surface back in as prose",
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

  it("the matcher catches the retired names and spares the surviving intent vocabulary", () => {
    expect(hasRetiredToolName(`call list_${OTW_PERSONS} first`)).toBe(true);
    expect(hasRetiredToolName(`open the day with list_${RISING}`)).toBe(true);
    // The surviving intent/interest lane shares the open_to_work fragment
    // (or the list_ prefix) with the retired names and must stay clean.
    expect(hasRetiredToolName("open_to_work_derived is the live educational refusal")).toBe(false);
    expect(hasRetiredToolName("OPEN_TO_WORK_MOBILITY_LEVELS stays")).toBe(false);
    expect(hasRetiredToolName("deriveOpenToWork stays")).toBe(false);
    expect(hasRetiredToolName("list_job_interests stays")).toBe(false);
    expect(hasRetiredToolName("list_person_interests stays")).toBe(false);
    // …and the word boundaries themselves: a retired name embedded in a
    // longer identifier is a different symbol, on either side.
    expectEmbeddedNamesSpared();
    // The prose tokens are assembled too, so pin that they are the real
    // words — the English pair by code point (this guard must stay outside
    // its own grep surface), the Japanese one as the searchable literal the
    // template style pins.
    expectRealProseTokens();
  });
});
