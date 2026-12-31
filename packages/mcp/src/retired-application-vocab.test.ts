import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself, and so a verbatim
// replace-all over any one token cannot rewrite the ban into vacuity.
const DOOR_TOOL = "submit_" + "application";
const DOOR_EXPORT = "submitApplication" + "Tool";
const DOOR_PRECHECK = "requireSubmittable" + "Pair";
// The three selection tools' old names, their exports, and the old refusal
// resource (renamed to `person_or_selection`).
const LIST_TOOL = "list_" + "applications";
const GET_TOOL = "get_" + "application";
const WITHDRAW_TOOL = "withdraw_" + "application";
const LIST_EXPORT = "listApplications" + "Tool";
const GET_EXPORT = "getApplication" + "Tool";
const WITHDRAW_EXPORT = "withdrawApplication" + "Tool";
const REFUSAL_RESOURCE = "person_or_" + "application";
// `get_employer_thread`'s slot field: the slots hang off the pair's selection
// record, so the field is `interviewSlots` (contract major 2).
const THREAD_SLOT_FIELD = "preApplication" + "Slots";
const DB_DOOR = "applyTo" + "Job";
const DB_DOOR_FOR_PERSON = "applyToJob" + "ForPerson";
const MATERIAL_GATE = "enforceApplication" + "MaterialGate";
const MATERIAL_FULFIL = "fulfillApplication" + "MaterialDesignations";
const CANDIDACY_FANOUT = "publishCandidacy" + "Notifications";
const TEXT_ERROR = "ApplicationText" + "TooLongError";
const TEXT_BOUND = "MAX_APPLICATION_" + "TEXT_LENGTH";
const LANE_PHRASE = "pre-" + "application";
const LANE_PREFIX = "pre" + "Application";
const LANE_SNAKE = "pre_" + "application";

/**
 * The banned vocabulary, matched case-insensitively so snake, camel, and
 * SCREAMING forms all hit. Order is the report order, nothing more.
 */
const TOKENS = [
  DOOR_TOOL,
  DOOR_EXPORT,
  DOOR_PRECHECK,
  LIST_TOOL,
  GET_TOOL,
  WITHDRAW_TOOL,
  LIST_EXPORT,
  GET_EXPORT,
  WITHDRAW_EXPORT,
  REFUSAL_RESOURCE,
  THREAD_SLOT_FIELD,
  DB_DOOR,
  DB_DOOR_FOR_PERSON,
  MATERIAL_GATE,
  MATERIAL_FULFIL,
  CANDIDACY_FANOUT,
  TEXT_ERROR,
  TEXT_BOUND,
  LANE_PHRASE,
  LANE_PREFIX,
  LANE_SNAKE,
] as const;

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

describe("retired application-door vocabulary", () => {
  it(
    "no app/package source reintroduces the retired identifiers",
    () => {
      const offenders: string[] = [];
      for (const [file, text] of REAL_SOURCE_TEXT) {
        if (file === guardFile) continue;
        const rel = relative(repoRoot, file);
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
