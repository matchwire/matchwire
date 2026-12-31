// A permanent document can say that an identifier is retired while source still uses it
// (ADR-0230). Check only a code span directly governed by a retirement predicate. A
// column can be absent from one table but present in another. Match parsed identifiers,
// exact string literals and file names so a comment cannot keep an identifier alive. The
// exception ledger can name a retired part of an identifier, never the whole identifier.
// Reviewers must check the meaning of that part. Parse Markdown and MDX before splitting
// sentences. Mask separators and backticks inside code spans so a dotted name or a
// wrapped line cannot detach the claim from its subject. Preserve offsets for
// diagnostics. Temporary source fixtures can disappear during a scan, but a missing
// document or a parse failure must surface.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parse as micromarkParse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { mdxjs } from "micromark-extension-mdxjs";
import ts from "typescript";
import { excerpt, sentenceDigest, splitSentences } from "./check-subject-rule.mjs";
import { UnreadableSourceError, parseSource } from "./js-source-view.mjs";
import { readFileIfPresent } from "./sweep-fs.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSTRUMENT = "scripts/check-absence-claims.mjs";

// --- scan set (R1, R4) — exported; the self-test pins each walk's scope ------

/** The ledger of human-read partial retirements (R6). Repo-root-relative, posix. */
export const LEDGER_FILE = "scripts/absence-claims-ledger.json";

/** ADRs: every `*.md` directly under the directory except the index. */
export const DECISIONS_DIR = "docs/decisions";
export const DECISIONS_FLOOR = 200;
export const DECISIONS_SENTINEL =
  "docs/decisions/0226-copy-guards-judge-the-subject-of-a-terms-claim-and-a-shrink-only-ledger-names-the-subject-where-the-machine-cannot-read-it.md";

/** The conventions document, read whole; the floor is in characters. */
export const CONVENTIONS_FILE = "docs/domain-conventions.md";
export const CONVENTIONS_FLOOR = 50_000;

/**
 * Every `README.md` under the repository root, recursively. `docs/db/README.md`
 * is tbls output, but its input — the schema comments — is scanned nowhere
 * else, so it stays in (ADR-0166: the fix goes into the schema and a regenerate).
 */
export const README_ROOTS = ["."];
export const README_SKIP = [
  "node_modules",
  "dist",
  "build",
  ".turbo",
  ".react-router",
  "coverage",
  "graphify-out",
];
export const README_FLOOR = 35;
export const README_SENTINELS = ["README.md", "packages/mcp/README.md", "docs/db/README.md"];

/** Every `.mdx` page under the docs content root. */
export const DOCS_CONTENT_DIR = "apps/docs/content";
export const DOCS_PAGE_FLOOR = 30;
export const DOCS_SENTINEL = "apps/docs/content/docs/en/index.mdx";

/** The existence set: source under these roots, by extension, minus the skips. */
export const SOURCE_ROOTS = ["apps", "packages"];
export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mjs", ".cjs"];
export const SOURCE_SKIP_DIRS = [
  "node_modules",
  "dist",
  "build",
  ".turbo",
  ".react-router",
  "coverage",
  "__snapshots__",
  "drizzle",
  "testing",
];
export const SOURCE_SKIP_PREFIXES = ["apps/web-e2e/"];
export const SOURCE_SKIP_FILE = /\.(?:test|spec)\./;
export const SOURCE_FLOOR = 900;
export const SOURCE_SENTINELS = [
  "packages/mcp/src/tools.ts",
  "packages/db/src/schema.ts",
  "apps/web/app/root.tsx",
];

/** The floors by walk, overridable for a self-test copy that carries only sentinels. */
export const DEFAULT_FLOORS = Object.freeze({
  decisions: DECISIONS_FLOOR,
  conventions: CONVENTIONS_FLOOR,
  readmes: README_FLOOR,
  docsPages: DOCS_PAGE_FLOOR,
  source: SOURCE_FLOOR,
});

// --- prose view (R2) ----------------------------------------------------------

/** Token types whose whole span is blanked: code that is not prose, and markup that is not text. */
export const BLANKED_TOKENS = [
  "codeFenced",
  "codeIndented",
  "htmlFlow",
  "htmlText",
  "mdxjsEsm",
  "mdxFlowExpression",
  "mdxTextExpression",
  "mdxJsxFlowTag",
  "mdxJsxTextTag",
];

const LINE_TERMINATORS = new Set(["\n", "\r"]);
/**
 * The characters `splitSentences` cuts on, plus the backtick it reads as a
 * block opener at a line start; masked inside a code span so `a.b` stays one
 * sentence and a span at a wrapped line's head stays in its sentence.
 */
const CUT_CHARACTERS = new Set(["。", "．", ".", "!", "?", "！", "？", "|", ";", "；", "`"]);
const MASK = "\u0001";

/** A refusal from the document's own grammar, carried to the violation list. */
class UnreadableDocumentError extends Error {
  constructor(message, { path, line = 1 } = {}) {
    super(message);
    this.name = "UnreadableDocumentError";
    this.path = path;
    this.line = line;
  }
}

function markdownEvents(text, path) {
  const extensions = path.endsWith(".mdx") ? [mdxjs()] : [gfm()];
  try {
    return postprocess(
      micromarkParse({ extensions })
        .document()
        .write(preprocess()(text, undefined, true)),
    );
  } catch (error) {
    throw new UnreadableDocumentError(
      `${path} does not parse in the document's grammar (${path.endsWith(".mdx") ? "MDX" : "GFM"}) — ${error?.reason ?? error?.message}`,
      { path, line: error?.place?.line ?? error?.line ?? 1 },
    );
  }
}

function blankTokens(blanked, view) {
  for (const [start, end] of blanked) {
    for (let i = start; i < end; i++) {
      if (!LINE_TERMINATORS.has(view[i])) view[i] = " ";
    }
  }
}

function maskCutCharacters(spans, masked) {
  for (const [start, end] of spans) {
    for (let i = start; i < end; i++) {
      if (CUT_CHARACTERS.has(masked[i])) masked[i] = MASK;
    }
  }
}

/**
 * `{ view, masked }` for a Markdown or MDX document. `view` is the prose with
 * every blanked token replaced by spaces of the same length (line terminators
 * kept, so offsets and lines are the original's); `masked` is `view` with the
 * cut characters inside code spans replaced by a control character, the text
 * `splitSentences` is handed (its backticks included, so a span at a line's
 * head is not read as a block opener). Throws `UnreadableDocumentError` when
 * the grammar refuses the document. A leading BOM is kept out of micromark and
 * added back to every offset (`preprocess()` strips one per pass).
 */
function proseView(text, path) {
  let bom = 0;
  while (text.charCodeAt(bom) === 0xfeff) bom += 1;
  const events = markdownEvents(text.slice(bom), path);
  const blanked = [];
  const spans = [];
  for (const [kind, token] of events) {
    if (kind !== "enter") continue;
    if (BLANKED_TOKENS.includes(token.type)) {
      blanked.push([token.start.offset + bom, token.end.offset + bom]);
    } else if (token.type === "codeText") {
      spans.push([token.start.offset + bom, token.end.offset + bom]);
    }
  }
  // micromark's offsets are UTF-16 units, so the view is assembled over the
  // string's own units, index by index.
  const view = text.split("");
  blankTokens(blanked, view);
  const masked = view.slice();
  maskCutCharacters(spans, masked);
  return { view: view.join(""), masked: masked.join("") };
}

/** 1-based line numbers by offset, over a precomputed table of line starts. */
function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

/**
 * `{ key, line, text }` per sentence of a document, keys being 1-based
 * ordinals in carrier order. The sentence text is sliced out of the unmasked
 * view, so a digest is taken over what the document says.
 */
export function documentSentences(text, path) {
  const { view, masked } = proseView(text, path);
  const lineOf = lineIndex(view);
  return splitSentences(masked).map((sentence, index) => ({
    key: String(index + 1),
    line: lineOf(sentence.offset),
    text: view.slice(sentence.offset, sentence.offset + sentence.text.length),
  }));
}

// --- the claim grammar (R3) -----------------------------------------------------

/**
 * The shape of an identifier inside a code span: a word of `[\w$]` joined by
 * `.` `:` `-` (a tool name, a table, a job id, a dotted key, a file base name).
 * A path carries `/` and is out of shape — a file is named by its base name or
 * not at all.
 */
export const IDENTIFIER_FORM = /^[A-Za-z_$][\w$]*(?:[.:-][\w$]+)*$/;
/** `KEY-123`, `ADR-0226`, `D-060`: tracker and ledger keys, never identifiers. */
export const REFERENCE_KEY = /^[A-Z]{1,5}-\d+$/;
/** From this length a plain, unpunctuated word in backticks is read as a name, not prose. */
const PLAIN_IDENTIFIER_MIN_LENGTH = 8;

/**
 * Whether a code span's text is read as an identifier: in shape, not a
 * reference key, and either punctuated (`_` `.` `:` `-`), camel-cased (an
 * upper-case letter after the first), or eight characters or longer — a
 * short plain word (`name`, `terms`) is prose in backticks, not a name.
 */
export function isIdentifierForm(text) {
  if (!IDENTIFIER_FORM.test(text) || REFERENCE_KEY.test(text)) return false;
  return (
    /[_.:-]/.test(text) || /[A-Z]/.test(text.slice(1)) || text.length >= PLAIN_IDENTIFIER_MIN_LENGTH
  );
}

const EN_F1 =
  /^\s*(?:is|are|was|were)(?:\s+(?:now|already))?\s+(?:retired|removed|gone|dropped|deleted)\b/i;
const EN_F2 =
  /^\s*(?:(?:does|do)\s+not\s+exist|no\s+longer\s+exists?|(?:is|are)\s+no\s+longer\s+(?:present|there|registered|exported|defined))\b/i;
/** A place after the predicate: "`name` is gone from every input" is an absence somewhere, not of `name`. */
const EN_LOCATION = /^\s+(?:from|in|on|at|inside|within|under)\b/i;
/** The verb directly before the span, not hyphenated ("since-retired `X` field" is an adjective). */
const EN_F3_BEFORE = /(?:^|[^-\w])(?:removed|retired|dropped|deleted)(?:\s+the)?\s*$/i;
/** After the span: the end, a stop, or a conjunction — "removed the `X` wiring" retires a part. */
const EN_F3_AFTER = /^\s*(?:$|[,;.)—:]|(?:and|or|but)\b)/i;
/** "は削除できない" (cannot delete) and "を退役していない" (have not retired) make no retirement claim. */
const JA_NEGATED =
  "(?!できない|できず|しない|せず|していない|してない|しておらず|されない|されず|されていない|されておらず|しなかった|されなかった)";
const JA_F4 = new RegExp(
  `^\\s?(?:は|が|も)\\s?(?:もう|今は|既に|すでに)?\\s?(?:無い|無く|存在しない|(?:退役|廃止|削除)${JA_NEGATED})`,
);
const JA_F5 = new RegExp(`^\\s?を\\s?(?:退役|廃止|削除|落と|消)${JA_NEGATED}`);
const ZH_F6 = /^\s?(?:已|已经|已經)?\s?(?:退役|移除|删除|刪除|废弃|廢棄|不存在)/;

/** "arm of `X` is gone", "wiring on `X` was removed": the two words before the span name a part. */
function partBefore(before) {
  const words = before.trim().split(/\s+/).slice(-2);
  return words.some((word) => /^(?:of|on)$/i.test(word));
}
/**
 * In "`users` には `X` が無い" (users lacks X), a place marked by に or には ("in") right
 * before the span makes the absence local, as `of`/`on` do in English. The
 * span matters. An adverb ending in に, as in "既に `X` は無い" (X is already absent), is
 * not a place.
 */
const JA_PLACE_BEFORE = /`\s?(?:に|には)\s*$/;

/**
 * Emphasis and link markup wrapping the span (`**\`X\`**`, `[\`X\`](p)`)
 * and one gloss after it (情報収集中 means "gathering information" in `\`X\` (情報収集中) is retired`) sit
 * between the span and its predicate without changing what the predicate is
 * about; they are stepped over before the forms are read.
 */
const MARKUP_BEFORE = /[[*_~]+$/;
const MARKUP_AFTER = /^(?:\]\([^)]*\)|[*_~]+)/;
const GLOSS_AFTER = /^\s*[(（][^()（）]*[)）]/;

const CODE_SPAN = /`([^`]+)`/g;

/**
 * Every absence claim a sentence carries: `{ identifier, form }` per code span
 * that is an identifier in shape and sits directly in one of the six forms.
 * Read on the whitespace-collapsed sentence; the identifier is taken as
 * written.
 */
export function absenceClaims(sentence) {
  const collapsed = sentence.replace(/\s+/g, " ").trim();
  const claims = [];
  for (const match of collapsed.matchAll(CODE_SPAN)) {
    const identifier = match[1];
    if (!isIdentifierForm(identifier)) continue;
    const before = collapsed.slice(0, match.index).replace(MARKUP_BEFORE, "");
    const after = collapsed
      .slice(match.index + match[0].length)
      .replace(MARKUP_AFTER, "")
      .replace(GLOSS_AFTER, "");
    let form = null;
    const f1 = EN_F1.exec(after);
    if (f1 !== null && !partBefore(before) && !EN_LOCATION.test(after.slice(f1[0].length))) {
      form = "F1";
    } else if (EN_F2.test(after) && !partBefore(before)) {
      form = "F2";
    } else if (EN_F3_BEFORE.test(before) && EN_F3_AFTER.test(after)) {
      form = "F3";
    } else if (JA_F4.test(after) && !JA_PLACE_BEFORE.test(before)) {
      form = "F4";
    } else if (JA_F5.test(after)) {
      form = "F5";
    } else if (ZH_F6.test(after)) {
      form = "F6";
    }
    if (form !== null) claims.push({ identifier, form });
  }
  return claims;
}

// --- walks --------------------------------------------------------------------

/** Files under `dir` (repo-relative posix paths), pruning `skipDirs` and dot-directories; symlinks are not followed. */
function walkFiles(root, rel, skipDirs, pick, out) {
  const isRepoRoot = rel === ".";
  const dir = isRepoRoot ? root : join(root, rel);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return out;
    throw error;
  }
  for (const entry of entries) {
    const path = isRepoRoot ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (skipDirs.includes(entry.name) || entry.name.startsWith(".")) continue;
      walkFiles(root, path, skipDirs, pick, out);
    } else if (entry.isFile() && pick(path, entry.name)) {
      out.push(path);
    }
  }
  return out;
}

/** Repo-relative paths of the ADRs (the index excluded), sorted. */
export function collectDecisions(root) {
  const dir = join(root, DECISIONS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .sort()
    .map((file) => `${DECISIONS_DIR}/${file}`);
}

/** Repo-relative paths of every README.md under the roots, sorted. */
export function collectReadmes(root) {
  const out = [];
  for (const start of README_ROOTS) {
    walkFiles(root, start, README_SKIP, (_path, name) => name === "README.md", out);
  }
  return out.sort();
}

/** Repo-relative paths of every docs page, sorted. */
export function collectDocsPages(root) {
  return walkFiles(root, DOCS_CONTENT_DIR, [], (path) => path.endsWith(".mdx"), []).sort();
}

/** Repo-relative paths of the existence set, sorted. */
export function collectSourceFiles(root) {
  const out = [];
  for (const start of SOURCE_ROOTS) {
    walkFiles(
      root,
      start,
      SOURCE_SKIP_DIRS,
      (path, name) =>
        SOURCE_EXTENSIONS.some((extension) => name.endsWith(extension)) &&
        !SOURCE_SKIP_FILE.test(name) &&
        !SOURCE_SKIP_PREFIXES.some((prefix) => path.startsWith(prefix)),
      out,
    );
  }
  return out.sort();
}

function scanSetViolation(message) {
  return { file: INSTRUMENT, line: 1, rule: "absence-claims-scan-set", message };
}

function unreadableViolation(file, line, message) {
  return { file, line, rule: "absence-claims-unreadable", message };
}

// --- existence (R4) -------------------------------------------------------------

const TOKEN_KINDS = {
  identifier: new Set([ts.SyntaxKind.Identifier, ts.SyntaxKind.PrivateIdentifier]),
  string: new Set([ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral]),
};

/**
 * The existence set of a tree: `identifiers`, `strings` and `basenames`, each
 * a Map from the spelling to the first source file (in sorted order) that
 * carries it; `files` is the walk; `violations` carries the walk's floor and
 * sentinel checks and every file the parser refused. Built once per tree.
 * `files` is the enumeration (a seam for the self-test); an entry that has
 * vanished by read time contributes nothing, not even its basename.
 */
export function collectExistence(root, floor = SOURCE_FLOOR, files = collectSourceFiles(root)) {
  const violations = [];
  if (files.length === 0) violations.push(scanSetViolation("the source walk is empty"));
  else if (files.length <= floor) {
    violations.push(
      scanSetViolation(
        `the source walk has ${files.length} files — at or under its floor of ${floor}`,
      ),
    );
  }
  for (const sentinel of SOURCE_SENTINELS) {
    if (!files.includes(sentinel)) {
      violations.push(scanSetViolation(`sentinel source ${sentinel} is missing from the walk`));
    }
  }
  const identifiers = new Map();
  const strings = new Map();
  const basenames = new Map();
  const record = (map, key, file) => {
    if (!map.has(key)) map.set(key, file);
  };
  for (const file of files) {
    const text = readFileIfPresent(join(root, file));
    if (text === null) continue;
    record(basenames, basename(file), file);
    let sourceFile;
    try {
      sourceFile = parseSource(text, file);
    } catch (error) {
      if (!(error instanceof UnreadableSourceError)) throw error;
      violations.push(unreadableViolation(file, error.line, error.message));
      continue;
    }
    const visit = (node) => {
      // A private name's token is `#name`; the name a document would write is `name`.
      if (node.kind === ts.SyntaxKind.PrivateIdentifier) {
        record(identifiers, node.text.slice(1), file);
      } else if (TOKEN_KINDS.identifier.has(node.kind)) {
        record(identifiers, node.text, file);
      } else if (TOKEN_KINDS.string.has(node.kind)) record(strings, node.text, file);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { files, identifiers, strings, basenames, violations };
}

/** `{ file, kind }` where `kind` names the evidence, or null when X is absent from the source. */
export function existenceOf(existence, identifier) {
  if (existence.identifiers.has(identifier)) {
    return { file: existence.identifiers.get(identifier), kind: "identifier" };
  }
  if (existence.strings.has(identifier)) {
    return { file: existence.strings.get(identifier), kind: "string" };
  }
  if (existence.basenames.has(identifier)) {
    return { file: existence.basenames.get(identifier), kind: "file name" };
  }
  return null;
}

// --- carriers (R1) --------------------------------------------------------------

/**
 * Every sentence of every document in the scan set under `root` as a unit —
 * `{ carrier, key, line, text, group }` — with the walks pinned non-empty,
 * above their floors and carrying their sentinels. Returns `{ units,
 * violations, census }`; an unreadable document is a violation, not a skip.
 */
export function collectCarriers(root, floors = DEFAULT_FLOORS) {
  const units = [];
  const violations = [];
  const census = { decisions: 0, conventions: 0, readmes: 0, docsPages: 0 };

  const readDocument = (carrier) => {
    const text = readFileSync(join(root, carrier), "utf8");
    return text;
  };

  const recordDocumentSentences = (carrier, group, text) => {
    let sentences;
    try {
      sentences = documentSentences(text, carrier);
    } catch (error) {
      if (!(error instanceof UnreadableDocumentError)) throw error;
      violations.push(unreadableViolation(carrier, error.line, error.message));
      return;
    }
    for (const sentence of sentences) units.push({ carrier, group, ...sentence });
  };

  const walk = (label, group, files, floor, sentinels) => {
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
    for (const file of files) recordDocumentSentences(file, group, readDocument(file));
    return files.length;
  };

  census.decisions = walk(DECISIONS_DIR, "decisions", collectDecisions(root), floors.decisions, [
    DECISIONS_SENTINEL,
  ]);

  if (!existsSync(join(root, CONVENTIONS_FILE))) {
    violations.push(scanSetViolation(`carrier ${CONVENTIONS_FILE} is missing`));
  } else {
    const text = readDocument(CONVENTIONS_FILE);
    recordDocumentSentences(CONVENTIONS_FILE, "conventions", text);
    census.conventions = text.length;
    if (text.length <= floors.conventions) {
      violations.push(
        scanSetViolation(
          `carrier ${CONVENTIONS_FILE} has ${text.length} characters — at or under its floor of ${floors.conventions}`,
        ),
      );
    }
  }

  census.readmes = walk("README", "readme", collectReadmes(root), floors.readmes, README_SENTINELS);
  census.docsPages = walk(DOCS_CONTENT_DIR, "docs", collectDocsPages(root), floors.docsPages, [
    DOCS_SENTINEL,
  ]);

  return { units, violations, census };
}

// --- ledger (R6) ------------------------------------------------------------------

const LEDGER_FIELDS = ["carrier", "key", "identifier", "sha256", "part", "reason"];

function ledgerViolation(message) {
  return { file: LEDGER_FILE, line: 1, rule: "absence-claims-ledger", message };
}

/** Reads the ledger under `root`; a missing or malformed file is itself a violation. */
function loadLedger(root) {
  const path = join(root, LEDGER_FILE);
  if (!existsSync(path))
    return { rows: [], violations: [ledgerViolation("the ledger file is missing")] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      rows: [],
      violations: [ledgerViolation(`the ledger does not parse as JSON: ${error.message}`)],
    };
  }
  if (!Array.isArray(parsed)) {
    return { rows: [], violations: [ledgerViolation("the ledger must be an array of rows")] };
  }
  return { rows: parsed, violations: [] };
}

function checkFieldsPresent(row, violations, where) {
  for (const field of LEDGER_FIELDS) {
    if (typeof row[field] !== "string" || row[field].trim() === "") {
      violations.push(
        ledgerViolation(`${where} (${row.carrier ?? "?"}:${row.key ?? "?"}): ${field} is empty`),
      );
    }
  }
}

/** Direction 4 of the ratchet, plus shape: every field present, and `part` is a part, not X itself. */
export function validateLedgerRows(rows) {
  const violations = [];
  const seen = new Set();
  rows.forEach((row, index) => {
    const where = `row ${index + 1}`;
    if (row === null || typeof row !== "object") {
      violations.push(ledgerViolation(`${where} is not an object`));
      return;
    }
    checkFieldsPresent(row, violations, where);
    if (
      typeof row.part === "string" &&
      typeof row.identifier === "string" &&
      row.part.trim() === row.identifier.trim()
    ) {
      violations.push(
        ledgerViolation(
          `${where} (${row.carrier}:${row.key}): part is the identifier ${row.identifier} itself — if the whole identifier retired, fix the sentence's tense; the ledger is not a way around a wrong tense`,
        ),
      );
    }
    const identity = `${row.carrier}\u0000${row.key}\u0000${row.identifier}\u0000${row.sha256}`;
    if (seen.has(identity)) {
      violations.push(ledgerViolation(`${where} is a duplicate (${row.carrier}:${row.key})`));
    }
    seen.add(identity);
  });
  return violations;
}

// --- the check (R5) -----------------------------------------------------------------

function groupRowsByCarrierKey(ledgerRows, rowsAt) {
  for (const row of ledgerRows) {
    if (row === null || typeof row !== "object") continue;
    const at = `${row.carrier}\u0000${row.key}`;
    if (!rowsAt.has(at)) rowsAt.set(at, []);
    rowsAt.get(at).push(row);
  }
}

function pushDeadRowViolations(ledgerRows, used, staleRows, violations) {
  for (const row of ledgerRows) {
    if (row === null || typeof row !== "object") continue;
    if (used.has(row) || staleRows.has(row)) continue;
    violations.push(
      ledgerViolation(
        `dead row: ${row.carrier}:${row.key} (${row.identifier}) — the sentence no longer makes the claim, the carrier is gone, the key changed, or the identifier left the source and the sentence became true. Delete the row to confirm the shrink`,
      ),
    );
  }
}

/**
 * Pure check: `{ file, line, rule, message }[]`, empty when the tree is green.
 * `rule` is `absence-claim` (a claim whose identifier is still in the source
 * and no live ledger row names the retired part), `absence-claims-ledger` (a
 * row that is dead, stale, or names no honest part), `absence-claims-scan-set`
 * (a walk that came back empty, under its floor, or without a sentinel) or
 * `absence-claims-unreadable` (a document or source file its own grammar
 * refused). `ledger` bypasses the file and `floors` lowers the walks' floors —
 * both self-test seams for a copy that carries only sentinels.
 */
export function checkAbsenceClaims(root = REPO_ROOT, { ledger, floors } = {}) {
  const effectiveFloors = { ...DEFAULT_FLOORS, ...(floors ?? {}) };
  const violations = [];
  let ledgerRows;
  if (ledger === undefined) {
    const loaded = loadLedger(root);
    ledgerRows = loaded.rows;
    violations.push(...loaded.violations);
  } else {
    ledgerRows = ledger;
  }
  violations.push(...validateLedgerRows(ledgerRows));

  const existence = collectExistence(root, effectiveFloors.source);
  violations.push(...existence.violations);
  const collected = collectCarriers(root, effectiveFloors);
  violations.push(...collected.violations);

  const rowsAt = new Map();
  groupRowsByCarrierKey(ledgerRows, rowsAt);
  const used = new Set();
  const staleRows = new Set();

  for (const unit of collected.units) {
    const claims = absenceClaims(unit.text);
    if (claims.length === 0) continue;
    const digest = sentenceDigest(unit.text);
    const candidates = rowsAt.get(`${unit.carrier}\u0000${unit.key}`) ?? [];
    for (const { identifier } of claims) {
      const found = existenceOf(existence, identifier);
      if (found === null) continue; // a correct retirement record
      const live = candidates.find((row) => row.identifier === identifier && row.sha256 === digest);
      if (live !== undefined) {
        used.add(live);
        continue;
      }
      const stale = candidates.filter((row) => row.identifier === identifier);
      if (stale.length > 0) {
        for (const row of stale) staleRows.add(row);
        violations.push({
          file: unit.carrier,
          line: unit.line,
          rule: "absence-claims-ledger",
          message: `${unit.key}: "${excerpt(unit.text)}" — the ledger row's sha256 differs from the current sentence (a row cannot move to another sentence; delete the row and read the sentence again). The current sentence's sha256 = ${digest}`,
        });
        continue;
      }
      violations.push({
        file: unit.carrier,
        line: unit.line,
        rule: "absence-claim",
        message: `${unit.key}: "${excerpt(unit.text)}" — identifier ${identifier} is in ${found.file} (${found.kind}). Fix the sentence's tense, or, if only part of ${identifier} retired, write that part in the ledger (identifier=${identifier}, sha256=${digest})`,
      });
    }
  }

  pushDeadRowViolations(ledgerRows, used, staleRows, violations);

  return violations;
}

function main() {
  const violations = checkAbsenceClaims(REPO_ROOT);
  if (violations.length === 0) {
    console.log(
      "absence-claims:check ok — no identifier that a permanent document calls retired or absent is in the source, and every ledger row is live",
    );
    return;
  }
  for (const v of violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    console.error(`${v.file}:${v.line} [${v.rule}] ${v.message}`);
  }
  console.error(`absence-claims:check — ${violations.length} violation(s)`);
  process.exitCode = 1;
}

// realpath both sides (the check-int-preconditions.mjs idiom): argv[1] is not
// resolved while import.meta.url is, so a symlinked checkout (macOS's /var →
// /private/var temp root included) would skip main() and exit 0 — the silent
// green this guard exists to refuse. The self-test runs the CLI from exactly
// such a copy.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
