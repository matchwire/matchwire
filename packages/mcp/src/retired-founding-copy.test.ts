import { prdDocuments } from "./testing/plan-documents";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NEGOTI, RETIRED_CLAIMS, SCOUTS, retiredClaims } from "./testing/retired-founding-claims";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// These files live outside the directories that the scan visits.
const EXPLICIT_SOURCES = [
  join(repoRoot, "README.md"),
  join(repoRoot, "AGENTS.md"),
  join(repoRoot, "docs/domain-conventions.md"),
  join(repoRoot, "scripts/generate-llms-txt.mjs"),
].map((path) => relative(repoRoot, path));

const DOCS_CONTENT = join("apps", "docs", "content");
const DOCS_INDEX = join(DOCS_CONTENT, "docs", "en", "index.mdx");

/** Every `.mdx` page under `apps/docs/content`, so a new page joins the sweep on its own. */
function contentPages(): string[] {
  const pages: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".mdx")) pages.push(full);
    }
  };
  walk(join(repoRoot, DOCS_CONTENT));
  return pages;
}

type SweptOrigin = "explicit" | "docs-walk" | "prd-walk";

/**
 * Reads every swept file, tagged with which half of the scope contributed it.
 * `readFileSync` is deliberately unguarded: a renamed or deleted carrier must
 * throw here, rather than quietly leave a smaller sweep that still passes.
 */
function sweep(): Array<{ path: string; text: string; origin: SweptOrigin }> {
  const swept: Array<{ path: string; text: string; origin: SweptOrigin }> = EXPLICIT_SOURCES.map(
    (rel) => ({
      path: rel,
      text: readFileSync(join(repoRoot, rel), "utf8"),
      origin: "explicit",
    }),
  );
  for (const page of contentPages()) {
    swept.push({
      path: relative(repoRoot, page),
      text: readFileSync(page, "utf8"),
      origin: "docs-walk",
    });
  }
  for (const doc of prdDocuments(repoRoot)) {
    swept.push({
      path: relative(repoRoot, doc),
      text: readFileSync(doc, "utf8"),
      origin: "prd-walk",
    });
  }
  return swept;
}

// A repo-wide walk costs more than an ordinary test, so this sweep declares a
// budget above the shared floor (docs/decisions/0178). File-local because the
// floor's drift guard resolves an identifier only through a same-file `const`.
const SWEEP_TIMEOUT_MS = 60_000;

describe("retired founding copy in public product descriptions (ADR-0119, ADR-0135)", () => {
  it(
    "no public product description carries a retired founding claim",
    () => {
      const swept = sweep();

      // A missing entry would make the check pass without examining the file.
      expect([...EXPLICIT_SOURCES].sort()).toEqual([
        "AGENTS.md",
        "README.md",
        "docs/domain-conventions.md",
        "scripts/generate-llms-txt.mjs",
      ]);

      // The docs walk is real. Measured 11 pages when this guard landed; the
      // index page is the one that must never leave the sweep.
      const pages = swept.filter((file) => file.origin === "docs-walk").map((file) => file.path);
      expect(pages.length).toBeGreaterThan(8);
      expect(pages).toContain(DOCS_INDEX);

      // …and nothing was read empty.
      expect(swept.every((file) => file.text.length > 400)).toBe(true);

      const offenders = swept
        .filter((file) => retiredClaims(file.text).length > 0)
        .map((file) => `${file.path}: ${retiredClaims(file.text).join(", ")}`);
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it("the matcher fires on the retired claims and spares their live senses", () => {
    for (const claim of RETIRED_CLAIMS) {
      expect(retiredClaims(`before ${claim} after`)).toContain(claim);
    }
    // Case-insensitively: a heading or a bold run capitalizes differently.
    expect(retiredClaims(`**${SCOUTS.toUpperCase()} AND PITCHES**`).length).toBe(1);
    expect(retiredClaims("MCP / A2A-NATIVE").length).toBe(1);

    // Across a line break, which is how these carriers are actually written.
    expect(retiredClaims(`the company's agent ${SCOUTS}\nand pitches`).length).toBe(1);

    // The self-hosting guide's actual sentence shape:
    // the docker/.env.example line form fires BOTH the feature framing and
    // the slash pair, the plural rides the singular entry, and the wrap
    // between the words is caught like the others. This is the sentence the
    // subject reader greens (`agent` is a party marker), which is why these
    // three phrases stay here.
    expect(retiredClaims(`the agent/${NEGOTI}ation features need ANTHROPIC_API_KEY`)).toEqual([
      `${NEGOTI}ation feature`,
      `agent/${NEGOTI}ation`,
    ]);
    expect(retiredClaims(`${NEGOTI}ation\nfeatures stay dormant without the key`)).toEqual([
      `${NEGOTI}ation feature`,
    ]);
    // The onboarding FAQ's actual parenthetical shape: no `feature`
    // word, so ONLY the reverse slash pair can catch it — which is why the
    // pair is an entry at all.
    expect(retiredClaims(`bring your own ANTHROPIC_API_KEY (${NEGOTI}ation/agent) and`)).toEqual([
      `${NEGOTI}ation/agent`,
    ]);
    // Not covered, on purpose: a break INSIDE a hyphenated token
    // (`A2A-` + newline + `native`). Collapsing `-\s+` would corrupt markdown
    // list markers, which is a real false-positive class — unlike collapsing
    // whitespace. Same accepted class as a respelling: a new sentence, not a
    // regression of the old one. The slash pairs share that class one
    // character over: a line break straight after the slash collapses to
    // `agent/ ` + stem, which the slash-tight anchor does not match —
    // accepted residue, because the tight pair IS the anchor (a spaced
    // `agent / …` is live prose, below).

    // The live senses, and the reason the ban is by phrase: each of these
    // carries a banned phrase's words and must never be reported.
    expect(
      retiredClaims(`the ${SCOUTS.slice(0, -1)} vocabulary itself retires to conversation`),
    ).toEqual([]);
    expect(retiredClaims("each side works through its own agent, over MCP")).toEqual([]);
    expect(retiredClaims("the A2A protocol is not a surface here")).toEqual([]);
    expect(retiredClaims(`JP ${NEGOTI}ation fields stay on the profile`)).toEqual([]);
    expect(retiredClaims(`a candidate's AI and a company's AI ${NEGOTI}ate directly`)).toEqual([]);
    // Known overreach, recorded rather than tuned: the feature framing is a
    // phrase ban with no subject reading, so a representative AI's own
    // "feature" trips it too. Nothing in the swept carriers says this today.
    expect(retiredClaims(`your AI's ${NEGOTI}ation feature`)).toEqual([`${NEGOTI}ation feature`]);
    // Near miss for the feature-framing phrase: the word next to the stem is
    // not "feature", so the live sense stays silent.
    expect(retiredClaims(`${NEGOTI}ation-related profile fields stay on the profile`)).toEqual([]);
    // Near miss for the slash pairs: whitespace around the slash means a
    // prose alternation ("A or B"), not the retired pairing — the anchor is
    // the slash-TIGHT pair itself.
    expect(retiredClaims(`the agent / ${NEGOTI}ation split in the old harness`)).toEqual([]);

    // The fragments are assembled, so pin that they spell the real words.
    expect(`${NEGOTI}|${SCOUTS}`).toBe(
      String.fromCharCode(110, 101, 103, 111, 116, 105, 124, 115, 99, 111, 117, 116, 115),
    );
  });
});
