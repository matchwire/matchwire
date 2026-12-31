// EE-vocabulary guard over the public tree — the instrument behind
// `scripts/ee-vocabulary-guard.test.mjs`, which the scripts lane of `pnpm test`
// runs on every PR.
//
// The commercial features — billing and credits, per-job matching caps, staff
// SSO enforcement and SCIM, market data, the REST mirror and its API keys, the
// job webhooks — are moving out of this tree into the EE repository. While a
// feature's code moves, its VOCABULARY tends to stay behind: a notification
// kind string, a locale key, a test fixture that still spells `billing`, a
// negative pin naming a cap-reading function. The boundary lint (`biome.json`,
// `noRestrictedImports`) sees SPECIFIERS only, so none of that is visible to it.
// This guard reads the TOKENS — identifiers, whitespace-free string literals,
// locale catalog keys — and asks whether a word sequence that only means
// something in the commercial edition is still spelled anywhere in the public
// tree.
//
// The baseline freezes the hits the moves have left, in
// `scripts/ee-vocabulary-baseline.json` as `token → sorted files`, and the guard
// judges only the DIRECTION of change:
//
//   a (token, file) pair the scan finds and the baseline lacks → red, the word
//     spread into a new file;
//   a (token, file) pair the baseline carries and the scan no longer finds →
//     red, the baseline has to shrink (`--update-baseline` writes the
//     INTERSECTION of the baseline and today's hits; it never adds);
//   a baseline key that names no banned token → red, a dead key;
//   an exemption row with no live hit → red, a dead exemption.
//
// `--update-baseline` writes the whole hit set only when the file does not
// exist (the one bootstrap), and DELETES the file when the intersection is
// empty — an absent baseline reads as empty, so the day the last move merges the
// guard is simply the rule with nothing frozen beside it. It writes nothing at
// all while the scan itself is red (a floor broken, a sentinel missing, a file
// the parser refused, a dead exemption row): a partial checkout must not shrink
// the frozen debt to what it happened to contain. Adding a banned token
// later is not a bootstrap: its hits are removed in the same PR or the baseline
// is hand-written for review.
//
// Matching is by WORD SEQUENCE, never by substring: a spelling is cut into
// lower-case words at camelCase, `_`, `-`, `.`, `:` and `/` boundaries, and a
// `words` row fires when its own words appear CONTIGUOUSLY in that sequence.
// So `stripeWebhook`, `MAX_STRIPE_EVENT_BYTES` and `/webhooks/stripe` are all
// `stripe`, while `stripes`, `credited`, `checkbox` and `placeholder` are not
// hits (whole words only). A `whole` row fires only when a whole spelling
// equals it exactly — an identifier's text, a string literal or one of its
// `.` `:` `/`-cut segments, a locale key's segment — so the snake_case
// `matching_paused` property name fires and the camelCase `matchingPaused` does
// not. That is the shape for the notification kinds `matching_paused` /
// `matching_resumed`, whose words (matching, paused) also spell the community's
// organization-level pause, and for the two job-webhook table names, whose
// words (webhook, endpoints) are contained in the community's
// `personWebhookEndpoints`.
//
// Source is read with TypeScript's own parser through `js-source-view.mjs`
// (ADR-0190): comments, regular expressions and JSX text are not tokens, and a
// string that contains whitespace is prose — a description, a test name, a log
// line — and belongs to the copy guards, not to this one. A file the parser
// refuses is REPORTED, never absorbed (ADR-0197, the `check-string-limits.mjs`
// stance). Locale catalogs are read as JSON and only their keys are read; the
// values stay with `pnpm i18n:check` and `pnpm subject-rule:check`.
//
// The scan set is a standing walk (`readdirSync`), never a grep, and it is
// pinned the way every walk here is: floors and sentinels, so a `toEqual([])`
// over an empty enumeration is red rather than green. Tests, e2e and fixtures
// are IN the set — a move takes its tests and fixtures with it, and what it
// forgets is exactly what this guard exists to count. `scripts/` is in for the
// same reason: `matching-capture-boundary.test.mjs` pinned seven cap-reading
// functions until the cap's move unpinned them.
//
// The same reading cuts the other way for a NEW public test: an example string
// or fixture spelling planted there — a test id, a fake's key, a sample scope,
// a route path — is a token like any other, and one whose words contain a row
// of the table (`org-nav-usage` contains nav, usage) is a spread into a new file.
// Spell planted examples with none of the table's words — the name of an item
// the community edition already has (`org-nav-profile`) is the safe pick —
// and when a deletion in the same PR takes a frozen hit with it, shrink the
// baseline there with `--update-baseline` rather than in a follow-up.
//
// The walk runs against a LIVE tree (sibling tests in the node --test lane
// create and remove on-tree fixtures), so a file that vanishes between
// enumeration and read is a skip — see scripts/sweep-fs.mjs.
//
// Deliberately NOT a test file: a runner import here would make the instrument a
// test of its own.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { UnreadableSourceError, parseSource } from "./js-source-view.mjs";
import { readFileIfPresent } from "./sweep-fs.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSTRUMENT = "scripts/ee-vocabulary-guard.mjs";

// --- scan set — every constant is exported; the narrowing lists are pinned by identity ---

/** The frozen debt, `token → sorted repo-relative files`. Repo-root-relative, posix. */
export const BASELINE_FILE = "scripts/ee-vocabulary-baseline.json";

/** Where source is walked from. */
export const SOURCE_ROOTS = ["apps", "packages", "scripts"];

/** What `js-source-view.mjs` reads as JavaScript or TypeScript; `.mdx` is a document and is not read. */
export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"];

/**
 * Directories pruned from the walk, plus every directory whose name starts with
 * a dot. `drizzle` holds the frozen migrations and their snapshots — history,
 * not live code.
 */
export const SKIP_DIRS = [
  "node_modules",
  "dist",
  "build",
  ".turbo",
  ".react-router",
  ".next",
  "coverage",
  "drizzle",
];

/** The guard's own two files spell the banned table and are never scanned. */
export const GUARD_FILES = [
  "scripts/ee-vocabulary-guard.mjs",
  "scripts/ee-vocabulary-guard.test.mjs",
];

/** `apps/web/app/locales/<locale>/<namespace>.json` — keys are read, values are not. */
export const LOCALES_DIR = "apps/web/app/locales";

/** Floors for the two walks (3,273 sources and 148 catalogs measured on 2026-10-07). */
export const DEFAULT_FLOORS = Object.freeze({ sources: 2500, locales: 140 });

/** Files each walk must enumerate; a rename updates the pin instead of evading it. */
export const DEFAULT_SENTINELS = Object.freeze({
  sources: [
    "packages/db/src/schema.ts",
    "apps/web/app/root.tsx",
    "packages/schema/src/notification.ts",
    "scripts/matching-capture-boundary.test.mjs",
  ],
  locales: ["apps/web/app/locales/en/common.json"],
});

// --- the banned table -------------------------------------------------------------

/**
 * Match either contiguous words or a whole identifier, string or key segment. Keep
 * ambiguous words out of this list. For example, checkout can refer to Git, hold to a job
 * state, and subscriptions to Web Push. Use the feature's specific identifiers instead.
 */
export const BANNED_TOKENS = Object.freeze([
  { token: "stripe", match: "words", origin: "billing" },
  { token: "credit", match: "words", origin: "billing" },
  { token: "credits", match: "words", origin: "billing" },
  { token: "billing", match: "words", origin: "billing" },
  { token: "replenish", match: "words", origin: "billing" },
  { token: "purchase", match: "words", origin: "billing" },
  { token: "checkoutSession", match: "words", origin: "billing" },
  { token: "checkoutOutcome", match: "words", origin: "billing" },
  { token: "capacityEdge", match: "words", origin: "billing" },
  { token: "scim", match: "words", origin: "SCIM" },
  { token: "requireStaffSso", match: "words", origin: "SSO enforcement" },
  { token: "ssoEnforcement", match: "words", origin: "SSO enforcement" },
  { token: "staffSsoPolicy", match: "words", origin: "SSO enforcement" },
  { token: "staffSsoPolicies", match: "words", origin: "SSO enforcement" },
  { token: "staffSsoRequirement", match: "words", origin: "SSO enforcement" },
  { token: "marketTransparency", match: "words", origin: "market" },
  { token: "marketBenchmark", match: "words", origin: "market" },
  { token: "marketRate", match: "words", origin: "market" },
  { token: "marketRead", match: "words", origin: "contract" },
  { token: "matching_paused", match: "whole", origin: "contract" },
  { token: "matching_resumed", match: "whole", origin: "contract" },
  { token: "matchingLimit", match: "words", origin: "matching caps" },
  { token: "matchingLimits", match: "words", origin: "matching caps" },
  { token: "matchingUsage", match: "words", origin: "matching caps" },
  { token: "matchingCounts", match: "words", origin: "matching caps" },
  { token: "jobMatchingPause", match: "words", origin: "matching caps" },
  { token: "jobMatchingPaused", match: "words", origin: "matching caps" },
  { token: "jobMatchingNotPaused", match: "words", origin: "matching caps" },
  { token: "matchesJobPaused", match: "words", origin: "matching caps" },
  { token: "pausedJob", match: "words", origin: "matching caps" },
  { token: "jobsWithoutPlace", match: "words", origin: "matching caps" },
  { token: "usageUnit", match: "words", origin: "usage" },
  { token: "usageCount", match: "words", origin: "usage" },
  { token: "orgUsage", match: "words", origin: "usage" },
  { token: "navUsage", match: "words", origin: "usage" },
  { token: "mutualOpenings", match: "words", origin: "usage" },
  { token: "openapi", match: "words", origin: "REST" },
  { token: "openApi", match: "words", origin: "REST" },
  { token: "apiCredential", match: "words", origin: "API keys" },
  { token: "apiCredentials", match: "words", origin: "API keys" },
  { token: "mwSk", match: "words", origin: "API keys" },
  { token: "mwPat", match: "words", origin: "API keys" },
  { token: "webhook_endpoints", match: "whole", origin: "job webhooks" },
  { token: "webhook_deliveries", match: "whole", origin: "job webhooks" },
]);

/**
 * Spellings exempted from the table, each by EXACT spelling in ONE occurrence
 * kind — never by substring and never by word sequence, so an exemption can
 * hide one community identifier and nothing beside it — and, when the row
 * names `files`, in those repo-relative files only, so the same spelling
 * anywhere else is the spread it would be without the row. A row with no live
 * hit is red: a dead exemption is debt of the same kind as a dead baseline
 * entry (one live hit in any of its files keeps it alive, so a row with two
 * files dies only when both hits are gone). A move that leaves a community
 * spelling the table reaches adds its row with the reason in the same PR.
 */
export const EXEMPTIONS = Object.freeze([
  // The community backend must return the same 404 for the OpenAPI path as for an unknown
  // path. Only the test of that behavior and its control may name these paths. Remove the
  // exemptions if the test retires.
  {
    token: "/openapi.json",
    kind: "string",
    files: ["apps/backend/src/app-edition-routes.test.ts"],
    reason:
      "The test checks that a bundle can register this path and that the community backend returns 404 without the bundle.",
  },
  {
    token: "/openapi-never-existed.json",
    kind: "string",
    files: ["apps/backend/src/app-edition-routes.test.ts"],
    reason:
      "The test uses this unregistered path to compare its 404 response with the response for the missing bundle route.",
  },
  // The community-canon guard (scripts/product-canon-edition.test.mjs)
  // spells the words it bans from docs/product-canon.md as its own list; five
  // of them are rows of this table. The spelling is the rule's, not a fixture's,
  // so the file is exempted for exactly those five strings and nothing else.
  {
    token: "billing",
    kind: "string",
    files: ["scripts/product-canon-edition.test.mjs"],
    reason:
      "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
  },
  {
    token: "credit",
    kind: "string",
    files: ["scripts/product-canon-edition.test.mjs"],
    reason:
      "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
  },
  {
    token: "credits",
    kind: "string",
    files: ["scripts/product-canon-edition.test.mjs"],
    reason:
      "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
  },
  {
    token: "purchase",
    kind: "string",
    files: ["scripts/product-canon-edition.test.mjs"],
    reason:
      "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
  },
  {
    token: "stripe",
    kind: "string",
    files: ["scripts/product-canon-edition.test.mjs"],
    reason:
      "The test lists this word to detect it in the community product canon. Remove the exemption when the test stops checking the word.",
  },
  // The configuration tests need to spell the terms they forbid in .env.example and the
  // development README. Exempt only those three words and two variable prefixes.
  {
    token: "billing",
    kind: "string",
    files: ["scripts/ee-dev-public-surface.test.mjs"],
    reason:
      "The test lists this word to detect billing terms in .env.example. Remove the exemption when the test stops checking the word.",
  },
  {
    token: "credit",
    kind: "string",
    files: ["scripts/ee-dev-public-surface.test.mjs"],
    reason:
      "The test lists this word to detect billing terms in .env.example. Remove the exemption when the test stops checking the word.",
  },
  {
    token: "stripe",
    kind: "string",
    files: ["scripts/ee-dev-public-surface.test.mjs"],
    reason:
      "The test lists this word to detect billing terms in .env.example. Remove the exemption when the test stops checking the word.",
  },
  {
    token: "MW_BILLING",
    kind: "string",
    files: ["scripts/ee-dev-public-surface.test.mjs"],
    reason:
      "The test lists this prefix to detect billing variables in docs/development/README.md. Remove the exemption when the test stops checking the prefix.",
  },
  {
    token: "MW_STRIPE",
    kind: "string",
    files: ["scripts/ee-dev-public-surface.test.mjs"],
    reason:
      "The test lists this prefix to detect billing variables in docs/development/README.md. Remove the exemption when the test stops checking the prefix.",
  },
]);

/** The occurrence kinds an exemption may name and a hit may carry. */
export const OCCURRENCE_KINDS = ["identifier", "string", "locale-key"];

/** The violation rules this guard emits, in the order the CLI lists them. */
export const RULES = [
  "ee-vocabulary-spread",
  "ee-vocabulary-shrink",
  "ee-vocabulary-dead-key",
  "ee-vocabulary-dead-exemption",
  "ee-vocabulary-unreadable",
  "ee-vocabulary-scan-set",
];

// --- words ------------------------------------------------------------------------

/**
 * The word sequence of a spelling: a boundary before every upper-case letter
 * that follows a lower-case letter or a digit (`stripeWebhook`), before the
 * last capital of an all-caps run that an initial-capital word follows
 * (`SSOEnforcement` → sso, enforcement), and at every non-alphanumeric
 * character; lower-cased, empties dropped.
 */
export function splitWords(spelling) {
  return spelling
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

function containsSequence(words, needle) {
  outer: for (let start = 0; start + needle.length <= words.length; start++) {
    for (let offset = 0; offset < needle.length; offset++) {
      if (words[start + offset] !== needle[offset]) continue outer;
    }
    return true;
  }
  return false;
}

const ROW_WORDS = new Map(BANNED_TOKENS.map((row) => [row.token, splitWords(row.token)]));

/** Where a string or a locale key is cut into the segments a `whole` row is compared with. */
const WHOLE_SEGMENT_SEPARATOR = /[.:/]/;

function splitSpelling(kind, spelling) {
  if (!OCCURRENCE_KINDS.includes(kind)) {
    throw new Error(`ee-vocabulary-guard: unknown occurrence kind ${JSON.stringify(kind)}`);
  }
  const words = splitWords(spelling);
  const segments =
    kind === "identifier" ? [spelling] : [spelling, ...spelling.split(WHOLE_SEGMENT_SEPARATOR)];
  return { words, segments };
}

/**
 * The banned rows a spelling fires, for one occurrence kind. `words` rows are
 * read against the spelling's word sequence for every kind; `whole` rows
 * against the whole spelling and, for a string or a locale key, each of its
 * `.` `:` `/`-cut segments — never against a part of an identifier.
 */
export function rowsFiring(spelling, kind) {
  const { words, segments } = splitSpelling(kind, spelling);
  return BANNED_TOKENS.filter((row) =>
    row.match === "words"
      ? containsSequence(words, ROW_WORDS.get(row.token))
      : segments.includes(row.token),
  ).map((row) => row.token);
}

// --- walks ------------------------------------------------------------------------

/** Files under `rel` (repo-relative posix), pruning `SKIP_DIRS` and dot-directories; symlinks are not followed. */
function walkFiles(root, rel, pick, out) {
  let entries;
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return out;
    throw error;
  }
  for (const entry of entries) {
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.includes(entry.name) || entry.name.startsWith(".")) continue;
      walkFiles(root, path, pick, out);
    } else if (entry.isFile() && pick(path, entry.name)) {
      out.push(path);
    }
  }
  return out;
}

/** Repo-relative paths of the source walk, sorted. */
export function collectSourceFiles(root) {
  const out = [];
  for (const start of SOURCE_ROOTS) {
    walkFiles(
      root,
      start,
      (path, name) =>
        SOURCE_EXTENSIONS.some((extension) => name.endsWith(extension)) &&
        !GUARD_FILES.includes(path),
      out,
    );
  }
  return out.sort();
}

/** Repo-relative paths of every `<locale>/<namespace>.json` catalog, sorted. */
export function collectLocaleFiles(root) {
  const dir = join(root, LOCALES_DIR);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const locale of readdirSync(dir, { withFileTypes: true })) {
    if (!locale.isDirectory()) continue;
    for (const entry of readdirSync(join(dir, locale.name), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".json")) {
        out.push(`${LOCALES_DIR}/${locale.name}/${entry.name}`);
      }
    }
  }
  return out.sort();
}

function scanSetViolation(message) {
  return { file: INSTRUMENT, line: 1, rule: "ee-vocabulary-scan-set", message };
}

function unreadableViolation(file, line, message) {
  return { file, line, rule: "ee-vocabulary-unreadable", message };
}

/** The floor, sentinel and exclusion checks of one walk's enumeration. */
function checkWalk(label, files, floor, sentinels, violations) {
  if (files.length === 0) violations.push(scanSetViolation(`the ${label} walk is empty`));
  else if (files.length <= floor) {
    violations.push(
      scanSetViolation(
        `the ${label} walk has ${files.length} files — at or under its floor of ${floor}`,
      ),
    );
  }
  for (const sentinel of sentinels) {
    if (!files.includes(sentinel)) {
      violations.push(scanSetViolation(`sentinel ${sentinel} is missing from the ${label} walk`));
    }
  }
  for (const file of files) {
    if (GUARD_FILES.includes(file)) {
      violations.push(scanSetViolation(`${file} is in the walk — the guard does not scan itself`));
    }
  }
}

// --- tokens -------------------------------------------------------------------------

const IDENTIFIER_KINDS = new Set([ts.SyntaxKind.Identifier, ts.SyntaxKind.PrivateIdentifier]);
const STRING_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);
const WHITESPACE = /\s/;

/**
 * `{ spelling, kind, line }` for every token of a parsed source that this guard
 * reads: identifiers (a private name without its `#`) and whitespace-free
 * string literals and template chunks. Comments, regular expressions, JSX text
 * and strings carrying whitespace yield nothing.
 */
export function sourceTokens(sourceFile) {
  const tokens = [];
  const lineOf = (node) =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const visit = (node) => {
    if (IDENTIFIER_KINDS.has(node.kind)) {
      const spelling =
        node.kind === ts.SyntaxKind.PrivateIdentifier ? node.text.slice(1) : node.text;
      tokens.push({ spelling, kind: "identifier", line: lineOf(node) });
    } else if (STRING_KINDS.has(node.kind)) {
      const spelling = node.text;
      if (spelling.length > 0 && !WHITESPACE.test(spelling)) {
        tokens.push({ spelling, kind: "string", line: lineOf(node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return tokens;
}

/** Flattened `a.b.c` keys of a parsed catalog object, in document order. */
export function flattenKeys(value, prefix = "") {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const keys = [];
  for (const [key, child] of Object.entries(value)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (child !== null && typeof child === "object" && !Array.isArray(child)) {
      keys.push(...flattenKeys(child, path));
    } else {
      keys.push(path);
    }
  }
  return keys;
}

/** 1-based line of the first `"<segment>":` in the catalog text, 1 when not found. */
function lineOfKey(text, key) {
  const segment = key.slice(key.lastIndexOf(".") + 1);
  const index = text.indexOf(`${JSON.stringify(segment)}:`);
  if (index < 0) return 1;
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === "\n") line += 1;
  return line;
}

/**
 * `{ spelling, kind: "locale-key", line }` for every key of one catalog file,
 * spelled `<namespace>:<a.b.c>` so the namespace is part of the word sequence.
 * Throws a `SyntaxError` when the JSON does not parse.
 */
export function localeTokens(text, file) {
  const namespace = file.slice(file.lastIndexOf("/") + 1, -".json".length);
  const parsed = JSON.parse(text);
  return flattenKeys(parsed).map((key) => ({
    spelling: `${namespace}:${key}`,
    kind: "locale-key",
    line: lineOfKey(text, key),
  }));
}

// --- the scan -----------------------------------------------------------------------

/**
 * Check each exemption separately. Two files may both ban `billing` and only one may
 * still need its exemption.
 */
function exempting(exemptions, spelling, kind, file) {
  return exemptions.filter(
    (row) =>
      row.token === spelling &&
      row.kind === kind &&
      (row.files === undefined || row.files.includes(file)),
  );
}

/**
 * Every hit in a tree: `{ token, file, line, spelling, kind }`, plus the scan
 * set's own violations (floors, sentinels, exclusions, unreadable files) and a
 * census. `files` is the enumeration seam (`{ sources, locales }`) and
 * `exemptions` the table seam, both for the self-test; a file that has vanished
 * by read time contributes nothing. An exempted spelling is not a hit, and an
 * exemption no spelling used is a violation.
 */
export function scanTree(root, { floors, sentinels, files, exemptions = EXEMPTIONS } = {}) {
  const effectiveFloors = { ...DEFAULT_FLOORS, ...(floors ?? {}) };
  const effectiveSentinels = { ...DEFAULT_SENTINELS, ...(sentinels ?? {}) };
  const sources = files?.sources ?? collectSourceFiles(root);
  const locales = files?.locales ?? collectLocaleFiles(root);
  const violations = [];
  checkWalk("source", sources, effectiveFloors.sources, effectiveSentinels.sources, violations);
  checkWalk("locale", locales, effectiveFloors.locales, effectiveSentinels.locales, violations);

  const hits = [];
  const exemptionsUsed = new Set();
  const record = (file, tokens) => {
    for (const { spelling, kind, line } of tokens) {
      for (const token of rowsFiring(spelling, kind)) {
        const rows = exempting(exemptions, spelling, kind, file);
        if (rows.length > 0) {
          for (const row of rows) exemptionsUsed.add(row);
          continue;
        }
        hits.push({ token, file, line, spelling, kind });
      }
    }
  };

  for (const file of sources) {
    const text = readFileIfPresent(join(root, file));
    if (text === null) continue;
    try {
      record(file, sourceTokens(parseSource(text, file)));
    } catch (error) {
      if (!(error instanceof UnreadableSourceError)) throw error;
      violations.push(unreadableViolation(file, error.line, error.message));
    }
  }
  for (const file of locales) {
    const text = readFileIfPresent(join(root, file));
    if (text === null) continue;
    try {
      record(file, localeTokens(text, file));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      violations.push(
        unreadableViolation(file, 1, `${file} does not parse as JSON — ${error.message}`),
      );
    }
  }

  for (const row of exemptions) {
    if (!exemptionsUsed.has(row)) {
      const where = row.files === undefined ? "" : `, ${row.files.join(", ")}`;
      violations.push({
        file: INSTRUMENT,
        line: 1,
        rule: "ee-vocabulary-dead-exemption",
        message: `exemption row ${row.token} (${row.kind}${where}) has no live hit — delete the row to confirm the shrink`,
      });
    }
  }

  hits.sort(
    (a, b) =>
      a.token.localeCompare(b.token) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.spelling.localeCompare(b.spelling),
  );
  const pairs = pairsOf(hits);
  const census = {
    sources: sources.length,
    locales: locales.length,
    hits: hits.length,
    pairs: Object.values(pairs).reduce((sum, list) => sum + list.length, 0),
    tokens: Object.keys(pairs).length,
  };
  return { hits, violations, census };
}

/** `token → sorted files` of a hit list — the baseline's shape. */
export function pairsOf(hits) {
  const byToken = new Map();
  for (const hit of hits) {
    if (!byToken.has(hit.token)) byToken.set(hit.token, new Set());
    byToken.get(hit.token).add(hit.file);
  }
  const out = {};
  for (const token of [...byToken.keys()].sort()) out[token] = [...byToken.get(token)].sort();
  return out;
}

// --- the baseline ---------------------------------------------------------------------

function loadBaseline(root) {
  const path = join(root, BASELINE_FILE);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${BASELINE_FILE} must be an object that maps each word to a list of files`);
  }
  return parsed;
}

function intersect(baseline, pairs) {
  const next = {};
  for (const token of Object.keys(baseline).sort()) {
    const live = new Set(pairs[token] ?? []);
    const kept = [...new Set(baseline[token])].filter((file) => live.has(file)).sort();
    if (kept.length > 0) next[token] = kept;
  }
  return next;
}

function writeBaseline(root, next) {
  const path = join(root, BASELINE_FILE);
  if (Object.keys(next).length === 0) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
}

const BANNED_SET = new Set(BANNED_TOKENS.map((row) => row.token));

function ratchetViolations(hits, pairs, baseline) {
  const violations = [];
  const frozen = new Set();
  for (const [token, files] of Object.entries(baseline)) {
    if (!BANNED_SET.has(token)) {
      violations.push({
        file: BASELINE_FILE,
        line: 1,
        rule: "ee-vocabulary-dead-key",
        message: `baseline key ${token} is not in the banned table — delete the key`,
      });
      continue;
    }
    const live = new Set(pairs[token] ?? []);
    for (const file of files) {
      frozen.add(`${token}\u0000${file}`);
      if (!live.has(file)) {
        violations.push({
          file,
          line: 1,
          rule: "ee-vocabulary-shrink",
          message: `the hits for ${token} left this file — shrink the baseline: node ${INSTRUMENT} --update-baseline`,
        });
      }
    }
  }
  for (const hit of hits) {
    if (frozen.has(`${hit.token}\u0000${hit.file}`)) continue;
    violations.push({
      file: hit.file,
      line: hit.line,
      rule: "ee-vocabulary-spread",
      message: `EE word ${hit.token} spread — ${hit.kind} \`${hit.spelling}\`. Remove the word from the public tree, or send it to the move's issue`,
    });
  }
  return violations;
}

/**
 * The check: `{ violations, hits, census, baseline, baselineUpdated }`.
 * `violations` is empty exactly when the tree's hit pairs equal the baseline
 * and every walk is whole. `updateBaseline` rewrites the baseline to the
 * intersection first (bootstrap when absent, delete when empty) unless the
 * scan itself is red, so spread stays red after an update while shrink is
 * satisfied by it. `baseline` is
 * what the violations were judged against (absent reads as `{}`). `floors`,
 * `sentinels`, `files` and `exemptions` are the self-test seams of `scanTree`.
 */
export function checkEeVocabulary(root = REPO_ROOT, { updateBaseline = false, ...seams } = {}) {
  const scanned = scanTree(root, seams);
  const pairs = pairsOf(scanned.hits);
  const loaded = loadBaseline(root);
  let baseline = loaded ?? {};
  let baselineUpdated = false;
  // A red scan (a floor, a sentinel, a refused file, a dead exemption) writes nothing: the
  // intersection with a partial walk would shrink the frozen debt to what the
  // walk happened to contain, and the deletion path would delete it outright.
  if (updateBaseline && scanned.violations.length === 0) {
    baseline = loaded === null ? pairs : intersect(loaded, pairs);
    writeBaseline(root, baseline);
    baselineUpdated = true;
  }
  const violations = [...scanned.violations, ...ratchetViolations(scanned.hits, pairs, baseline)];
  violations.sort(
    (a, b) =>
      RULES.indexOf(a.rule) - RULES.indexOf(b.rule) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.message.localeCompare(b.message),
  );
  return { violations, hits: scanned.hits, census: scanned.census, baseline, baselineUpdated };
}

function main() {
  const args = process.argv.slice(2);
  const updateBaseline = args.length === 1 && args[0] === "--update-baseline";
  if (args.length > 0 && !updateBaseline) {
    console.error(`usage: node ${INSTRUMENT} [--update-baseline]`);
    process.exit(2);
  }
  const { violations, census, baselineUpdated } = checkEeVocabulary(REPO_ROOT, { updateBaseline });
  const size = `${census.tokens} words, ${census.pairs} pairs, ${census.hits} hits`;
  if (baselineUpdated) {
    console.log(
      `ee-vocabulary — shrank ${BASELINE_FILE} to its intersection with today's hits (${size})`,
    );
  } else if (updateBaseline) {
    console.error(`ee-vocabulary — the scan is red, so ${BASELINE_FILE} was not touched`);
  }
  if (violations.length === 0) {
    console.log(
      `ee-vocabulary ok — scanned ${census.sources} source files and ${census.locales} locale files; the hits (${size}) match the baseline`,
    );
    process.exit(0);
  }
  for (const v of violations) console.error(`${v.file}:${v.line} [${v.rule}] ${v.message}`);
  console.error(`ee-vocabulary — ${violations.length} violation(s)`);
  process.exit(1);
}

// realpath both sides (the check-int-preconditions.mjs idiom): argv[1] is not
// resolved while import.meta.url is, so a symlinked checkout would skip main()
// and exit 0 — the silent green this guard exists to refuse.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
