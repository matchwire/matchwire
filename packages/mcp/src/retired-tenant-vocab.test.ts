import { planningDocuments } from "./testing/plan-documents";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself.
const TENANT = "ten" + "ant";
const TENANT_ID = `${TENANT}Id`;

/** Any identifier containing the camel tenant-id (entraTenantId — Entra's own vocabulary — stays). */
const IDENTIFIER = new RegExp(`[Tt]${TENANT_ID.slice(1)}(?![A-Za-z0-9_$])`, "g");

/** True when `text` carries a retired tenant-id identifier (any camel compound, minus Entra's). */
function hasRetiredIdentifier(text: string): boolean {
  for (const match of text.matchAll(IDENTIFIER)) {
    let start = match.index;
    while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1] as string)) start--;
    if (!text.slice(start, match.index + match[0].length).startsWith("entra")) return true;
  }
  return false;
}

/** Retired viewer-scope tags and cross-visibility prose tokens. */
const TOKENS = [
  `intra_${TENANT}`,
  `cross_${TENANT}`,
  `cross-${TENANT}`,
  `same-${TENANT}`,
  `intra-${TENANT}`,
  `per-${TENANT}`,
];

/**
 * Empty and stays empty — the retired identifier has no justified carrier
 * left: the frozen v1 contracts moved to organization vocabulary on major 2
 * (their v1 snapshots are frozen JSON, outside this .ts sweep) and the queue
 * envelope's legacy-key acceptance was removed once its in-flight retry
 * window closed. Any entry added here is a regression to argue for, not a
 * convenience.
 */
const ALLOWED_FILES = new Set<string>();

/** Katakana form, assembled so this guard file never matches itself. */
const KATAKANA_TENANT = "テナ" + "ント";

/** The word in any casing, wherever it appears (prose or identifier). */
const WORD = new RegExp(TENANT, "gi");

/** True when markdown `text` carries the retired vocabulary (Entra-prefixed identifiers stay). */
function hasRetiredMarkdownVocab(text: string): boolean {
  if (text.includes(KATAKANA_TENANT)) return true;
  for (const match of text.matchAll(WORD)) {
    let start = match.index;
    while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1] as string)) start--;
    if (!text.slice(start, match.index).toLowerCase().startsWith("entra")) return true;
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

describe("retired tenant vocabulary", () => {
  it(
    "no app/package source reintroduces the tenant identifier or the retired scope tokens",
    () => {
      const offenders: string[] = [];
      for (const [file, text] of REAL_SOURCE_TEXT) {
        if (file === guardFile) continue;
        const rel = relative(repoRoot, file);
        if (!ALLOWED_FILES.has(rel) && hasRetiredIdentifier(text)) {
          offenders.push(`${rel}: ${TENANT_ID} identifier`);
        }
        for (const token of TOKENS) {
          if (text.includes(token)) {
            offenders.push(`${rel}: ${token}`);
          }
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "no file under prd/ or at the root of specs/ reintroduces the vocabulary as prose",
    () => {
      const offenders: string[] = [];
      for (const file of planningDocuments(repoRoot)) {
        if (hasRetiredMarkdownVocab(readFileSync(file, "utf8"))) {
          offenders.push(relative(repoRoot, file));
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it("the markdown matcher catches every retired form and spares Entra's", () => {
    expect(hasRetiredMarkdownVocab(`a ${TENANT} appears`)).toBe(true);
    expect(hasRetiredMarkdownVocab(`cross-${TENANT} visibility`)).toBe(true);
    expect(
      hasRetiredMarkdownVocab(`Multi-${TENANT.slice(0, 1).toUpperCase()}${TENANT.slice(1)} SaaS`),
    ).toBe(true);
    expect(hasRetiredMarkdownVocab(`snake ${TENANT}_id column`)).toBe(true);
    expect(hasRetiredMarkdownVocab(`同一${KATAKANA_TENANT}の読み`)).toBe(true);
    expect(hasRetiredMarkdownVocab(`entra${TENANT_ID} is Microsoft's`)).toBe(false);
    expect(hasRetiredMarkdownVocab("organization-scoped reads")).toBe(false);
  });
});
