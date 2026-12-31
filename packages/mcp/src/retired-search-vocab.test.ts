import { planningDocuments } from "./testing/plan-documents";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

/**
 * Employer-side candidate search is RETIRED and must not come back
 * (ADR-0134): employers meet candidates only as per-job match results,
 * pools, and the decision queue — people appear only out of matches, never
 * out of an employer-composed query. No app/package source may reintroduce
 * the retired MCP tool-name vocabulary, and no PRD or ACTIVE spec may plan
 * the surface back in as prose. DB-free repo sweep, runs under `pnpm test`
 * (the PR gate), following the retired-tenant-vocab posture — `specs/archive/`
 * is frozen history and stays outside the sweep.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself.
const CANDIDATES = "cand" + "idates";
const SAVED = "saved" + "_search";
const CANDIDATE_SEARCH = "candidate-" + "search";

/** The retired surface's wire vocabulary (the tool-surface ban's twin, for source text). */
const RETIRED_TOOL_NAMES = [
  `search_${CANDIDATES}`,
  `similar_${CANDIDATES}`,
  `list_${CANDIDATES}`,
  `create_${SAVED}`,
  `list_${SAVED}es`,
  `list_${SAVED}_arrivals`,
  `set_${SAVED}_notifications`,
];

/** Prose tokens for planning documents: the employer search concepts by name. */
const KANJI_CANDIDATE_SEARCH = "候補者" + "検索";
const KANJI_SAVED_SEARCH = "保存" + "検索";

/** Live source whose prose describes the surviving internal candidate facet predicate. */
const INTERNAL_FACET_PROSE_FILES = [
  "packages/schema/src/salary-rows.ts",
  "packages/schema/src/talent-pool.ts",
  "packages/schema/src/candidate-assessment.ts",
  "packages/schema/src/version.ts",
] as const;

/** Retired employer-search meanings, narrower than the preserved symbols and contract IDs. */
const RETIRED_SOURCE_PROSE = [
  `employer ${CANDIDATE_SEARCH}`,
  `${CANDIDATE_SEARCH} semantics`,
  `${CANDIDATE_SEARCH} facet contract`,
  `${CANDIDATE_SEARCH} facets contract`,
  `${CANDIDATE_SEARCH} counts`,
  `${CANDIDATE_SEARCH}-facet mapping`,
  "search predicate",
] as const;

function hasRetiredSourceProse(text: string): boolean {
  return RETIRED_SOURCE_PROSE.some((phrase) => text.includes(phrase));
}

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
 * merely contains it — `list_candidates` in particular is a suffix any
 * `*_list_candidates` symbol would carry, and a prefix of any
 * `list_candidates_*` one. No live tool embeds a retired name today; the
 * boundaries are what keep that true as the surface grows.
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

describe("retired employer-search vocabulary (ADR-0134)", () => {
  it(
    "no app/package source reintroduces a retired search tool name",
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
    "no file under prd/ or at the root of specs/ plans the employer search surface back in as prose",
    () => {
      const offenders: string[] = [];
      for (const file of planningDocuments(repoRoot)) {
        const text = readFileSync(file, "utf8");
        const hasRetiredSearchVocabulary =
          hasRetiredToolName(text) ||
          text.includes(KANJI_CANDIDATE_SEARCH) ||
          text.includes(KANJI_SAVED_SEARCH);
        if (hasRetiredSearchVocabulary) {
          offenders.push(relative(repoRoot, file));
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "the surviving internal candidate facet sources carry no retired employer-search meaning",
    () => {
      const offenders = INTERNAL_FACET_PROSE_FILES.filter((file) =>
        hasRetiredSourceProse(readFileSync(join(repoRoot, file), "utf8")),
      );
      expect(INTERNAL_FACET_PROSE_FILES).toHaveLength(4);
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it("the source-prose matcher catches retired meanings without banning preserved contract vocabulary", () => {
    for (const phrase of RETIRED_SOURCE_PROSE) {
      expect(hasRetiredSourceProse(`before ${phrase} after`)).toBe(true);
    }
    expect(hasRetiredSourceProse("candidateSearchFacetsSchema stays exported")).toBe(false);
    expect(
      hasRetiredSourceProse(
        "https://matchwire.dev/schema/candidate-search-facets/1 stays the public $id",
      ),
    ).toBe(false);
    expect(hasRetiredSourceProse("saved_search remains dormant and parseable")).toBe(false);
  });

  it("the matcher catches the retired names and spares the surviving suffix-sharing tool", () => {
    expect(hasRetiredToolName(`call search_${CANDIDATES} first`)).toBe(true);
    expect(hasRetiredToolName(`the list_${CANDIDATES} page read`)).toBe(true);
    // The word boundaries: a retired name embedded in a longer identifier is
    // a different symbol, on either side.
    expect(hasRetiredToolName(`pool_list_${CANDIDATES} is a different symbol`)).toBe(false);
    expect(hasRetiredToolName(`list_${CANDIDATES}_digest is a different symbol`)).toBe(false);
    // The surviving discovery lane keeps its own `search_` prefix.
    expect(hasRetiredToolName("search_job_postings stays")).toBe(false);
  });
});
