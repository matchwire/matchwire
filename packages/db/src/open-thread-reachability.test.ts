import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";
import { isSweepTarget } from "./choke-write-coverage";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

/**
 * The modules allowed to reach the thread-opening seam: its definition, its
 * production composers (`recordInterestCore`'s mutual transition, ADR-0142,
 * and `answerProposalTermsCore`'s yes to proposed terms), and the package
 * barrel that re-exports it. A further entry means a new surface can reach an
 * existence-claiming refusal — argue it in review, then add it here.
 */
const PERMITTED_REFERRERS = [
  "packages/db/src/agreements.ts",
  "packages/db/src/index.ts",
  "packages/db/src/interests.ts",
  "packages/db/src/messaging.ts",
];

// An identifier containing the same substring may be unrelated.
const SPARED_LOOKALIKES = [
  'import { openThreadInputSchema } from "@matchwire/schema";',
  "const parsed = openThreadInputSchema.parse(input);",
  "export type { OpenThreadInput };",
  '{t("job.openThread")}',
  '{t("list.openThread")}',
  "async function openThreadOnMutual(tx: Transaction) {}",
  "/** The strict, versioned input contract of `openThread`. */",
];

/**
 * Does this source reference the seam as a SYMBOL — a call, or a named
 * import/export specifier? Those are the only two shapes by which a module can
 * reach `openThread`/`openThreadCore`, since both live in `@matchwire/db` and
 * neither is a default export.
 *
 * Known limits (deliberate, the ADR-0101 detector's posture). What still
 * evades both arms: a WILDCARD re-export (`export * from "./messaging"`) opens
 * a new reachable surface while naming nothing — note the barrel below names
 * the seam explicitly today, so replacing that with a wildcard drops it from
 * the list and fails LOUD; an aliased dynamic destructure
 * (`const { openThread: open } = await import(…)`) and a computed
 * `db["openThread"]` are likewise invisible. Those stay on review discipline.
 * What does NOT evade: a plain aliased import (`import { openThread as x }` —
 * the specifier list is scanned) or a plain dynamic destructure (the call still
 * reads `openThread(`).
 *
 * Prose that merely NAMES the seam is spared on purpose — a JSDoc mention
 * reaches nothing. The one exception is prose sitting immediately after the
 * word `import`/`export` (`export {@link openThread}`), which arm 2 reads as a
 * specifier list; that direction fails loud rather than silent, so it is left
 * uncorrected.
 */
function referencesOpenThread(source: string): boolean {
  // A call: the identifier immediately followed by `(`. `openThreadOnMutual(`
  // and `openThreadInputSchema.parse(` are different symbols and never match.
  if (/\bopenThread(?:Core)?\(/.test(source)) return true;
  // A named import/export specifier, whole-identifier inside the braces.
  return /(?:import|export)\s*(?:type\s*)?\{[^}]*\bopenThread(?:Core)?\b[^}]*\}/.test(source);
}

function walk(dir: string, paths: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!GENERATED.directories.has(entry.name)) walk(join(dir, entry.name), paths);
    } else if (entry.isFile() && !GENERATED.files.has(entry.name)) {
      paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

/** Every in-scope production source, as repo-root-relative POSIX paths. */
function listProductionSources(): string[] {
  const paths: string[] = [];
  for (const layer of ["apps", "packages"]) {
    for (const entry of readdirSync(join(repoRoot, layer), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const dir of ["app", "src"]) {
        let files: string[];
        try {
          files = walk(join(repoRoot, layer, entry.name, dir));
        } catch {
          continue; // the layout dir does not exist for this workspace
        }
        for (const file of files) {
          const path = relative(repoRoot, file).split(sep).join("/");
          if (isSweepTarget(path)) paths.push(path);
        }
      }
    }
  }
  return paths.sort();
}

/**
 * Wordings that asserted the pre-check was an ORGANIZATION check. The doc's
 * conclusion (Stage1 threads are single-organization) was true; its mechanism
 * was the lie — one `organizationId` is written to both tables, so crossing
 * organizations is unrepresentable rather than denied (ADR-0070). Banned as
 * the mechanical face of that correction.
 */
const RETIRED_WORDINGS = [
  "belongs to the thread's organization",
  "organization check",
  "the seam owns the invariant",
  "participant_not_in_organization",
];

// Read during collection so filesystem latency stays outside each test's timeout.
const PRODUCTION_SOURCES = listProductionSources().map((path) => ({
  path,
  content: readFileSync(join(repoRoot, path), "utf8"),
}));

const SWEEP_TIMEOUT_MS = 60_000;

describe("openThread reachability (the existence-refusal is not an oracle)", () => {
  it(
    "production files that reference thread opening match PERMITTED_REFERRERS",
    () => {
      const referrers = PRODUCTION_SOURCES.filter((source) =>
        referencesOpenThread(source.content),
      ).map((source) => source.path);
      expect(referrers).toEqual(PERMITTED_REFERRERS);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "the walk scope is non-trivial and reaches every layer it must",
    () => {
      const paths = PRODUCTION_SOURCES.map((source) => source.path);
      // A broken walk would pass an empty sweep: pin the scope, not just the
      // result. Measured 928 files when this guard landed.
      expect(paths.length).toBeGreaterThan(500);
      // One file per layer the seam could plausibly leak into.
      expect(paths).toContain("packages/db/src/messaging.ts");
      expect(paths).toContain("packages/mcp/src/tool-text.ts");
      expect(paths).toContain("packages/schema/src/messaging.ts");
      expect(paths).toContain("apps/web/app/root.tsx");
    },
    SWEEP_TIMEOUT_MS,
  );

  it("the matcher catches both reference shapes", () => {
    expect(referencesOpenThread("return await openThreadCore(tx, input);")).toBe(true);
    expect(referencesOpenThread("const t = await openThread(db, input);")).toBe(true);
    expect(referencesOpenThread('import { openThreadCore } from "./messaging";')).toBe(true);
    expect(referencesOpenThread('import { listThreads, openThread } from "@matchwire/db";')).toBe(
      true,
    );
    expect(referencesOpenThread("export {\n  openThread,\n  postMessage,\n};")).toBe(true);
    expect(referencesOpenThread('import { openThread as open } from "@matchwire/db";')).toBe(true);
  });

  it("the matcher spares every lookalike that reaches nothing", () => {
    for (const lookalike of SPARED_LOOKALIKES) {
      expect(referencesOpenThread(lookalike), lookalike).toBe(false);
    }
  });

  it("messaging.ts carries no wording asserting an organization check", () => {
    const source = readFileSync(join(repoRoot, "packages/db/src/messaging.ts"), "utf8");
    expect(RETIRED_WORDINGS.filter((wording) => source.includes(wording))).toEqual([]);
    // Anti-vacuity: the file really is the seam, and the successor name is live.
    expect(source).toContain("export async function openThreadCore");
    expect(source).toContain('throw new MessagingRefusedError("participant_not_found");');
  });
});
