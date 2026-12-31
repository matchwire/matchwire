import { planningDocuments } from "./testing/plan-documents";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself.
const SCOUT = "sc" + "out";
const CANDIDATES = "cand" + "idates";

/** The retired surface's wire vocabulary (the tool-surface ban's twin, for source text). */
const RETIRED_TOOL_NAMES = [`send_${SCOUT}`, `get_${SCOUT}_quota`, `list_re${SCOUT}_${CANDIDATES}`];

/**
 * Prose tokens for planning documents: the employer sending concepts by every
 * name the retired surface went by — the outreach verb, the send allowance
 * (both the UI's word and the limit's), the send itself, and the re-outreach
 * lane. A document that plans any of them back in is planning the surface back
 * in, whichever word it reaches for.
 */
const PROSE_TOKENS = [
  "声を" + "かけ",
  "声" + "かけ",
  "送信" + "枠",
  "スカウト" + "送信",
  "スカウト" + "月次上限",
  "再" + "スカウト",
];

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
 * merely contains it. The retired names all share the `scout` fragment with
 * the SURVIVING reception/continuation tools, so the ban is by exact name and
 * never by fragment — the anti-vacuity case below names each survivor.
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
  expect(hasRetiredToolName(`resend_${SCOUT} is a different symbol`)).toBe(false);
  expect(hasRetiredToolName(`send_${SCOUT}_draft is a different symbol`)).toBe(false);
  expect(hasRetiredToolName(`org_get_${SCOUT}_quota is a different symbol`)).toBe(false);
}

function expectRealProseTokens() {
  for (const token of PROSE_TOKENS) {
    expect(`前置き${token}後置き`.includes(token)).toBe(true);
  }
  expect(PROSE_TOKENS).toContain("送信枠");
  expect(PROSE_TOKENS).toContain("再スカウト");
}

describe("retired employer-outreach vocabulary (ADR-0135)", () => {
  it(
    "no app/package source reintroduces a retired outreach tool name",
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
    "no file under prd/ or at the root of specs/ plans the employer send surface back in as prose",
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

  it("the matcher catches the retired names and spares the surviving reception tools", () => {
    expect(hasRetiredToolName(`call send_${SCOUT} first`)).toBe(true);
    expect(hasRetiredToolName(`read get_${SCOUT}_quota before composing`)).toBe(true);
    expect(hasRetiredToolName(`the list_re${SCOUT}_${CANDIDATES} page read`)).toBe(true);
    expect(hasRetiredToolName("reply_to_conversation stays")).toBe(false);
    expect(hasRetiredToolName("get_conversation stays")).toBe(false);
    expect(hasRetiredToolName("list_conversations stays")).toBe(false);
    expect(hasRetiredToolName("propose_conversation_interview_slot stays")).toBe(false);
    // …and the word boundaries themselves: a retired name embedded in a
    // longer identifier is a different symbol, on either side.
    expectEmbeddedNamesSpared();
    // The prose tokens are assembled too, so pin that they are the real words.
    expectRealProseTokens();
  });
});
