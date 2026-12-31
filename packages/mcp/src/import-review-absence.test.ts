import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { productTools } from "./tools";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * The one set every assertion below walks. Derived once, so the cardinality pin
 * binds the sweep itself: a later edit that narrows the walk (a `.filter()`, a
 * hand-written list) fails the identity assertion instead of quietly shrinking
 * the set a `toEqual([])` would still pass over.
 */
const SWEPT_NAMES: readonly string[] = productTools.map((tool) => tool.name);

// Match the verb so legitimate reads of imported material remain available.
const IMPORT_REVIEW_PATTERN = /(apply|dismiss|resolve)[_-]?import/i;

/**
 * Materials-inclusive export shapes. `zip` names the container, `archive`
 * names the route the person's browser reaches
 * (`apps/web/app/routes/profile-export-archive.tsx`), and `export_material*`
 * names the payload. No live tool name carries any of the three, so a future
 * `archive_*` verb trips this on purpose and needs the ADR-0092 conversation
 * rather than a quiet exemption. That posture is the shelf ban's next door
 * (`material-shelf-tools.integration.test.ts`), but the REACH is not: that one
 * scopes `archive|export` to the material tools, this one applies `archive`
 * across the whole registry. Deliberately wider, and wider is the part to re-audit if a
 * legitimate `archive_*` verb ever needs the name — unlike the import ban
 * above, this family carries no verb anchor.
 */
const MATERIALS_EXPORT_PATTERN = /zip|archive|export[_-]?material/i;

/** Live names the bans must never reach. */
const LIVE_NEIGHBOURS = ["register_material", "retry_material_import", "import_resume"] as const;

/**
 * Names the bans MUST reach — the shapes someone would plausibly register if
 * this absence were reopened by hand. A ban proved only against an empty
 * registry is a ban proved against nothing; these pin the other edge of the
 * token list, the one the positive control cannot see.
 */
const BANNED_SHAPES = [
  "apply_import_entries",
  "apply_import_summary",
  "applyImportLabel",
  "dismiss_import_entries",
  "resolve_import_entry",
  "export_profile_zip",
  "download_archive",
  "export_archive",
  "archive_export",
  "export_materials",
] as const;

/** The person's own import tray, by the six `_action` intents it actually has. */
const IMPORT_REVIEW_INTENTS = [
  "apply-import-entries",
  "apply-import-summary",
  "apply-import-label",
  "apply-import-name",
  "apply-import-url",
  "dismiss-import-entries",
] as const;

describe("import-review and materials-export absence", () => {
  it("registers no import-review verb", () => {
    const hits = SWEPT_NAMES.filter((name) => IMPORT_REVIEW_PATTERN.test(name));
    expect(hits).toEqual([]);
  });

  it("registers no materials-inclusive export verb", () => {
    const hits = SWEPT_NAMES.filter((name) => MATERIALS_EXPORT_PATTERN.test(name));
    expect(hits).toEqual([]);
  });

  it("leaves the live import and material verbs alone (positive control)", () => {
    // Without this, widening either pattern to a bare `/import/i` or
    // `/material/i` would still show two green bans while deleting the shelf.
    for (const name of LIVE_NEIGHBOURS) {
      expect(SWEPT_NAMES, `${name} must be registered for this control to bind`).toContain(name);
      expect(name, `${name} is live and must not match the import-review ban`).not.toMatch(
        IMPORT_REVIEW_PATTERN,
      );
      expect(name, `${name} is live and must not match the materials-export ban`).not.toMatch(
        MATERIALS_EXPORT_PATTERN,
      );
    }
  });

  it("actually fires on the shapes it bans (negative control)", () => {
    for (const name of BANNED_SHAPES) {
      expect(
        IMPORT_REVIEW_PATTERN.test(name) || MATERIALS_EXPORT_PATTERN.test(name),
        `${name} must trip one of the two bans`,
      ).toBe(true);
      expect(SWEPT_NAMES, `${name} must not be registered`).not.toContain(name);
    }
  });

  it("pins the swept set: the whole registry, at its shipped size", () => {
    // An empty list would pass every absence check. Compare lengths to catch a filtered
    // list, check the minimum to catch a reduced registry, and check the names
    // in case a field was renamed.
    expect(SWEPT_NAMES).toHaveLength(productTools.length);
    expect(productTools.length).toBeGreaterThanOrEqual(102);
    for (const name of SWEPT_NAMES) {
      expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it("keeps the codified absence in docs/domain-conventions.md", () => {
    // The guard is executable only for the tool surface; the REASONING lives in
    // prose, and prose deleted silently is how a decided absence decays back
    // into a pending one. Six names alone would let the paragraph be shrunk to
    // a bare list while every ground vanished, so two load-bearing statements are
    // pinned beside them: the seam that makes a tool face a weak alias (ground 2),
    // and the honesty clause that records `dismiss-import-entries` as PASSING
    // ADR-0085's three conditions rather than quietly re-filing it as a failure.
    expect(IMPORT_REVIEW_INTENTS).toHaveLength(6);
    const conventions = readFileSync(join(repoRoot, "docs", "domain-conventions.md"), "utf8");
    expect(conventions.length).toBeGreaterThan(1000);
    for (const intent of IMPORT_REVIEW_INTENTS) {
      expect(conventions, `${intent} must stay named in the codified absence`).toContain(intent);
    }
    expect(conventions, "ground (2) must keep naming the redundant seam").toContain(
      "saveCandidateProfileSections",
    );
    expect(conventions, "ground (2) must keep naming the tool it aliases").toContain(
      "update_candidate_profile",
    );
    // Whitespace-flattened: the phrase spans words, and a reflow of the
    // paragraph must not read as the clause having been deleted.
    const flattened = conventions.replace(/\s+/g, " ");
    expect(flattened, "the dismiss honesty clause must survive").toContain("passes all three");
  });
});
