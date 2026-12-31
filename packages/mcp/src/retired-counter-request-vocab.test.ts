import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself, and so a verbatim
// replace-all over any one token cannot rewrite the ban into vacuity.
const CR = "counter" + "_request";
const CRC = "Counter" + "Request";
const NOM = "Nomination";
// The four MCP tools.
const TOOL_FILE = `file_${CR}`;
const TOOL_REOFFER = `reoffer_${CR}`;
const TOOL_DECLINE = `decline_${CR}`;
const TOOL_LIST = `list_${CR}s`;
// The DB choke module's seams and reads.
const SEAM_FILE = `file${CRC}`;
const SEAM_REOFFER = `reoffer${CRC}`;
const SEAM_DECLINE = `decline${CRC}`;
const READ_PAGE = `list${CRC}sPage`;
const READ_COUNT = `count${CRC}sByStatus`;
const READ_GATE = `threadHas${NOM}`;
// The stated-terms schema module.
const RENDER_BLOCK = `render${NOM}Block`;
const TERMS_SCHEMA = `${NOM.toLowerCase()}TermsSchema`;
// The `get_conversation` v1 field that gated the filing arm.
const DETAIL_GATE = `has${NOM}`;
// The staff route (its routes.ts segment and its href form) and the web
// i18n namespace (its catalog file and its translation-call prefix).
const ROUTE_SEGMENT = `"counter-${"requests"}"`;
const ROUTE_HREF = `/counter-${"requests"}"`;
const NAMESPACE_FILE = `counter${"Requests"}.json`;
const NAMESPACE_CALL = `"counter${"Requests"}:`;
// The namespace as a hook argument (`useTranslation("…")`), the href in its
// template-literal and nested forms.
const NAMESPACE_HOOK = `("counter${"Requests"}")`;
const ROUTE_HREF_TEMPLATE = `/counter-${"requests"}\``;
const ROUTE_HREF_NESTED = `/counter-${"requests"}/`;
// The remaining exports the stack deleted (judge round, takeover seat): the
// statutory disclaimer, the seam's refusal error and notification publisher,
// the db read the reoffer form prefilled from, the web panel loader, and the
// snake spelling of the v1 detail gate.
const DISCLAIMER = `${NOM.toUpperCase()}_DISCLAIMER`;
const REFUSED_ERROR = `${CRC}RefusedError`;
const PUBLISH_NOTIFICATIONS = `publish${CRC}Notifications`;
const LATEST_FOR_THREAD = `getLatest${NOM}ForThread`;
const PANEL_LOADER = `loadThread${CRC}Panel`;
const DETAIL_GATE_SNAKE = `has_${NOM.toLowerCase()}`;
const TABLE_SNAKE = `${CR}s`;
const TABLE_EXPORT = `counter${"Requests"}`;
const TERMS_TABLE = `nomin${"ations"}`;
const ENUM_KINDS = `${CR.toUpperCase()}_KINDS`;
const ENUM_STATUSES = `${CR.toUpperCase()}_STATUSES`;
const ENUM_KIND_TYPE = `${CRC}Kind`;
const ENUM_STATUS_TYPE = `${CRC}Status`;
const ROW_TYPE = `${CRC}Row`;
const TERMS_ROW_TYPE = `New${NOM}`;
const ROUTE_HREF_BARE = `/counter-${"requests"}`;
// A drizzle declaration of either table under its SINGULAR name would slip
// past the plural tokens above (judge round): pin the `pgTable("…` and
// `.table("…` (pgSchema) prefixes, which reach the plural spellings too and
// never touch prose or the dormant notification kinds. Declared residue of
// a token sweep: a name passed through a const or a template literal is not
// a spelling and stays outside — the drizzle snapshot (`db:generate` no-op)
// and `schema-tables.test.ts`'s census are the guards for those.
const DECLARE_TABLE = `pgTable("${CR}`;
const DECLARE_TERMS_TABLE = `pgTable("${NOM.toLowerCase()}`;
const DECLARE_SCHEMA_TABLE = `.table("${CR}`;
const DECLARE_SCHEMA_TERMS_TABLE = `.table("${NOM.toLowerCase()}`;

/**
 * The banned vocabulary, matched case-insensitively so snake, camel, and
 * SCREAMING forms all hit. Order is the report order, nothing more.
 */
const TOKENS = [
  TOOL_FILE,
  TOOL_REOFFER,
  TOOL_DECLINE,
  TOOL_LIST,
  SEAM_FILE,
  SEAM_REOFFER,
  SEAM_DECLINE,
  READ_PAGE,
  READ_COUNT,
  READ_GATE,
  RENDER_BLOCK,
  TERMS_SCHEMA,
  DETAIL_GATE,
  ROUTE_SEGMENT,
  ROUTE_HREF,
  NAMESPACE_FILE,
  NAMESPACE_CALL,
  NAMESPACE_HOOK,
  ROUTE_HREF_TEMPLATE,
  ROUTE_HREF_NESTED,
  DISCLAIMER,
  REFUSED_ERROR,
  PUBLISH_NOTIFICATIONS,
  LATEST_FOR_THREAD,
  PANEL_LOADER,
  DETAIL_GATE_SNAKE,
  TABLE_SNAKE,
  TABLE_EXPORT,
  TERMS_TABLE,
  ENUM_KINDS,
  ENUM_STATUSES,
  ENUM_KIND_TYPE,
  ENUM_STATUS_TYPE,
  ROW_TYPE,
  TERMS_ROW_TYPE,
  ROUTE_HREF_BARE,
  DECLARE_TABLE,
  DECLARE_TERMS_TABLE,
  DECLARE_SCHEMA_TABLE,
  DECLARE_SCHEMA_TERMS_TABLE,
] as const;

/**
 * Empty and stays empty — the retired vocabulary has no justified live
 * carrier. Any entry added here is a regression to argue for, not a
 * convenience.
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

describe("retired terms-consultation vocabulary", () => {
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
      expect(ALLOWED_FILES.size).toBe(0);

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
