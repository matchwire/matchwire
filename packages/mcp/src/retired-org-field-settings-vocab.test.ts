import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

/**
 * The organization field-settings vocabulary is retired (ADR-0183): no
 * app/package source may reintroduce the mechanism's outward names — the
 * settings table name, the two removed MCP contract fields, and the
 * apply-time refusal reason. The mechanism's internal identifiers are not
 * watched: none reached a contract, a stored string or an outside caller.
 * DB-free repo sweep, runs under `pnpm test` (the PR gate), following the
 * `retired-placeholders.test.ts` posture.
 *
 * Deliberately OUTSIDE the sweep: frozen history — `specs/archive/`,
 * `CHANGELOG.md`, drizzle migrations/meta snapshots (non-.ts), and
 * `docs/decisions/` (ADR-0121's short record and ADR-0183's own listing) —
 * none of which sit on the scanned roots or extensions.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself, and so a verbatim
// replace-all over any one token cannot rewrite the ban into vacuity.
const SETTINGS_SNAKE = "organization_field_" + "settings";
const SECTION_POLICY = "section" + "Policy";
const ORGANIZATION_ITEMS = "organization" + "Items";
const REFUSAL_REASON = "profile_sections_" + "required";

/**
 * The banned vocabulary, matched case-insensitively so snake, camel, and
 * SCREAMING forms (`ORGANIZATION_FIELD_SETTINGS_VERSION` lowercases onto the
 * snake token) all hit. Order is the report order, nothing more.
 */
const TOKENS = [SETTINGS_SNAKE, SECTION_POLICY, ORGANIZATION_ITEMS, REFUSAL_REASON] as const;

/**
 * Empty and stays empty — the retired vocabulary has no justified live
 * carrier: the negative pins that assert the removed wire fields stay
 * removed assemble their literals instead of spelling them. Any entry added
 * here is a regression to argue for, not a convenience.
 */
const ALLOWED_FILES = new Set<string>();

/** Tokens `text` carries (case-insensitive), in report order. */
function retiredTokensIn(text: string): string[] {
  const lower = text.toLowerCase();
  return TOKENS.filter((token) => lower.includes(token.toLowerCase()));
}

const SOURCE_ROOTS = ["apps", "packages"] as const;
const SOURCE_EXTENSIONS = [".ts", ".tsx"] as const;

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
      SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))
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
const REAL_SOURCE_FILES = new Map(
  SOURCE_ROOTS.map((root) => [root, sourceFiles(join(repoRoot, root))] as const),
);
const REAL_SOURCE_TEXT = new Map<string, string>();
for (const files of REAL_SOURCE_FILES.values()) {
  for (const file of files) REAL_SOURCE_TEXT.set(file, readFileSync(file, "utf8"));
}

describe("retired org field-settings vocabulary", () => {
  it(
    "no app/package source reintroduces the retired identifiers",
    () => {
      const offenders: string[] = [];
      for (const [file, text] of REAL_SOURCE_TEXT) {
        if (file === guardFile) continue;
        const rel = relative(repoRoot, file);
        if (ALLOWED_FILES.has(rel)) continue;
        for (const token of retiredTokensIn(text)) {
          offenders.push(`${rel}: ${token}`);
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "the scan set is the declared one, and every root and extension contributes (anti-vacuity: scope)",
    () => {
      // Identity of the scoping lists, not a floor: emptying or narrowing any
      // of these must turn this test red, not leave the sweep silently green.
      expect(SOURCE_ROOTS).toEqual(["apps", "packages"]);
      expect(SOURCE_EXTENSIONS).toEqual([".ts", ".tsx"]);

      const byRoot = REAL_SOURCE_FILES;
      for (const root of SOURCE_ROOTS) {
        expect(byRoot.get(root)?.length ?? 0).toBeGreaterThan(0);
      }
      // Both extensions must actually contribute across the swept union —
      // narrowing to .ts alone (dropping every component) must go red here.
      const all = SOURCE_ROOTS.flatMap((root) => byRoot.get(root) ?? []);
      for (const ext of SOURCE_EXTENSIONS) {
        expect(all.some((file) => file.endsWith(ext))).toBe(true);
      }
      // The walk read non-trivial content (a sweep over empty files proves nothing).
      expect(all.some((file) => readFileSync(file, "utf8").length > 1000)).toBe(true);
    },
    SWEEP_TIMEOUT_MS,
  );
});
