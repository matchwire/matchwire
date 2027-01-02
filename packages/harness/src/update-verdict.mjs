// The form of what an isolated update reader hands out (ADR-0209 rules 3 and
// 4): one directory `pr-<pullRequest>-<headSha>/` holding `verdict.json` and,
// for the verdict `fixed` alone, `fix.patch`. The stage that seals the pair
// and the model-free step that applies it both call `readUpdateVerdict`, so
// there is one reading of the form and it refuses the same things on both
// sides. The pair is data from a process that read an outsider's text: every
// check is an exact match of the one form the sealing stage writes, never a
// list of spellings to turn away.
//
// A valid pair comes back as `{ ok: true, verdict, patchBytes, patchPaths }`;
// anything else as `{ ok: false, code, reason }`, where `code` is one of
// `REFUSAL_CODES` and `reason` is one line. The checks run in the order of
// `REFUSAL_CODES`, and the first one that fails is the one reported; the last
// four `patch-*` codes are one pass over the patch's lines, so among them
// the first line that fails decides. A file that cannot be opened is
// `file-type` at the moment it is opened; an error while reading an open file is thrown, not returned.
//
// `verdict.json` is exactly `serializeUpdateVerdict(verdict)`: ten keys in a
// fixed order, two-space indentation, one trailing line feed, UTF-8 with no
// byte-order mark, at most 16 KiB. Comparing the bytes with that serialization
// is what turns away a repeated key, which a JSON parser reads silently as the
// last one.
//
// The key `measures` holds three counts of the run that the sealing
// stage took outside the agent's container. The form before it had the other
// nine keys and the schema `UPDATE_VERDICT_SCHEMA_BEFORE_MEASURES`. A reader
// is started on one day and its pair is carried on a later one, so
// `readUpdateVerdict` reads that form too, chosen by the value of `schema`
// and held to its own canonical bytes; nothing writes it any more.
//
// `fix.patch` is the byte stream of
//   git -c core.quotePath=false diff --cached --binary --full-index \
//     --no-color --no-ext-diff --no-textconv --no-renames HEAD
// in a SHA-1 repository, and it is read with a grammar that accounts for
// every line: a file section opens with `diff --git a/<p> b/<p>`, carries the
// extended header lines git writes for an addition, a deletion, a mode change
// or a content change, then text hunks whose line counts are followed, or the
// two hunks of a binary patch, each decoded and inflated to the length it
// declares (git stops at a corrupt one, applies the sections before it and
// still exits 0). What the binary hunks of one patch inflate to has a fixed
// ceiling, checked against each hunk's declared length before any of it is
// inflated, so the patch's own claim never sets how much memory is asked for. A line that belongs to no section is a refusal, because `git apply` would otherwise find a second patch in it (a
// `---`/`+++` pair with no `diff --git` line is one) at a path this reading
// never saw. The limits here are limits of form. Which paths a patch may
// touch, and how large a change may be applied, belong to the applying step.
//
// The form has a second user: `error-verdict.mjs` reads the pair an isolated
// reader of production errors hands out. What the two forms share is here and
// exported — `readVerdictPair`, which runs every check above against a form's
// own keys, fields and directory name, and the checks of the values both carry
// (`reason`, `patch`, `producedAt`, a repository, a commit id).
//
// Node built-ins only.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";

export const UPDATE_VERDICT_SCHEMA = "matchwire.update-verdict/2";
/** The schema of the form that has no `measures`; it is read and never written. */
export const UPDATE_VERDICT_SCHEMA_BEFORE_MEASURES = "matchwire.update-verdict/1";
export const VERDICT_FILE = "verdict.json";
export const PATCH_FILE = "fix.patch";
export const VERDICT_MAX_BYTES = 16 * 1024;
export const PATCH_MAX_BYTES = 1_048_576;
/**
 * The most the binary hunks of one patch may inflate to, all of them together.
 * Text reaches a patch uncompressed, so only a binary file is behind this, and
 * the binaries of a tree are formats that are already compressed: under the
 * 1 MiB patch limit they inflate to about 1 MiB, and this leaves sixteen times
 * that. Without it a 1 MiB patch can ask for about 1 GiB.
 */
export const PATCH_INFLATED_MAX_BYTES = 16 * 1_048_576;
export const REASON_MAX_CODE_POINTS = 2000;
/** The three verdicts; a failure to repair or to finish reading is `do-not-merge`, said in `reason`. */
export const VERDICTS = ["merge-as-is", "do-not-merge", "fixed"];
/** The keys of `verdict.json`, in the order they are written. */
export const VERDICT_KEYS = [
  "schema",
  "repository",
  "pullRequest",
  "branch",
  "headSha",
  "verdict",
  "reason",
  "patch",
  "measures",
  "producedAt",
];
const VERDICT_KEYS_BEFORE_MEASURES = VERDICT_KEYS.filter((key) => key !== "measures");
const PATCH_KEYS = ["file", "sha256", "bytes"];
/**
 * The keys of `measures`, in the order they are written: the whole seconds the
 * agent's container ran, the requests the model relay forwarded and the reads
 * the egress relay sent to the package registry.
 */
export const MEASURE_KEYS = ["agentSeconds", "modelRequests", "registryRequests"];
/** The most one measure may be. */
export const MEASURE_MAX = 1_000_000;

/** Every `code` a refusal carries, in the order the checks run. */
export const REFUSAL_CODES = [
  "dir-unreadable", // not a directory that can be listed (a symbolic link to one included)
  "dir-entries", // an entry other than the two file names
  "file-type", // one of the two names is not a regular file
  "verdict-missing", // no verdict.json
  "verdict-size", // verdict.json is empty or over 16 KiB
  "verdict-encoding", // a byte-order mark, or bytes that are not UTF-8
  "verdict-json", // not JSON, or not one object
  "verdict-keys", // the form's keys (or the three of `patch` or of `measures`) are not exactly these, in this order
  "verdict-field", // a value is outside its form; `reason` names the key
  "verdict-form", // the bytes are not the canonical serialization (a repeated key lands here)
  "dir-name", // the directory is not named as the form names it (pr-<pullRequest>-<headSha>)
  "pair-mismatch", // `fixed` without fix.patch, or another verdict with one
  "patch-size", // fix.patch is empty or over 1 MiB
  "patch-digest", // its length or SHA-256 is not the one verdict.json records
  "patch-form", // a line outside the grammar of the diff command above
  "patch-path", // two different or quoted paths, a path outside the tree's own files, or one named twice
  "patch-mode", // a file mode other than 100644 and 100755 (a symbolic link, a submodule)
  "patch-inflated", // the binary hunks declare more than 16 MiB between them
];

class Refusal extends Error {
  constructor(code, reason) {
    super(reason);
    this.code = code;
  }
}

function refuse(code, reason) {
  throw new Refusal(code, reason);
}

/**
 * Characters no field carries: the Unicode category Other (control, format,
 * surrogate, private use, unassigned) and the line and paragraph separators.
 * `reason` alone may carry the line feed.
 */
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/u;
const UNPRINTABLE_BUT_LINE_FEED = /(?!\n)[\p{C}\p{Zl}\p{Zp}]/u;

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PRODUCED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function isBranch(value) {
  if (typeof value !== "string" || value.length > 255 || !value.startsWith("renovate/")) {
    return false;
  }
  return value
    .split("/")
    .every(
      (segment) =>
        BRANCH_SEGMENT.test(segment) &&
        !segment.includes("..") &&
        !segment.endsWith(".") &&
        !segment.endsWith(".lock"),
    );
}

export function isRepository(value) {
  if (typeof value !== "string" || !REPOSITORY.test(value)) return false;
  const name = value.slice(value.indexOf("/") + 1);
  return name !== "." && name !== "..";
}

export function isInstant(value) {
  if (typeof value !== "string" || !PRODUCED_AT.test(value)) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === `${value.slice(0, -1)}.000Z`;
}

export function isReason(value) {
  if (typeof value !== "string" || UNPRINTABLE_BUT_LINE_FEED.test(value)) return false;
  const codePoints = Array.from(value).length;
  return codePoints >= 1 && codePoints <= REASON_MAX_CODE_POINTS;
}

export const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sameKeys = (value, keys) =>
  Object.keys(value).length === keys.length &&
  Object.keys(value).every((key, index) => key === keys[index]);

function isPatchRecord(value) {
  return (
    value.file === PATCH_FILE &&
    typeof value.sha256 === "string" &&
    SHA256.test(value.sha256) &&
    isPositiveInteger(value.bytes) &&
    value.bytes <= PATCH_MAX_BYTES
  );
}

export const isCommitId = (value) => typeof value === "string" && SHA1.test(value);
/** `patch` is null or the record of `fix.patch`; it is checked against `verdict` afterwards. */
export const isPatch = (value) => value === null || isPatchRecord(value);
/** `measures` is an object whose every value is a whole number from 0 to `MEASURE_MAX`. */
const isMeasures = (value) =>
  isPlainObject(value) &&
  MEASURE_KEYS.every(
    (key) => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= MEASURE_MAX,
  );

/** The form of each key's value. */
const FIELD_FORMS = {
  schema: (value) => value === UPDATE_VERDICT_SCHEMA,
  repository: isRepository,
  pullRequest: isPositiveInteger,
  branch: isBranch,
  headSha: isCommitId,
  verdict: (value) => VERDICTS.includes(value),
  reason: isReason,
  patch: isPatch,
  measures: isMeasures,
  producedAt: isInstant,
};

/**
 * The bytes of `verdict.json` for a verdict object of the form whose keys are
 * `keys`, as text: the keys in their order, two-space indentation, one
 * trailing line feed. It validates nothing.
 */
export function serializeVerdict(verdict, keys) {
  const ordered = {};
  for (const key of keys) ordered[key] = verdict[key];
  if (isPlainObject(ordered.patch)) {
    const { file, sha256, bytes } = ordered.patch;
    ordered.patch = { file, sha256, bytes };
  }
  if (isPlainObject(ordered.measures)) {
    const { agentSeconds, modelRequests, registryRequests } = ordered.measures;
    ordered.measures = { agentSeconds, modelRequests, registryRequests };
  }
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * The bytes of `verdict.json` for a verdict object, as text: the ten keys in
 * their order, two-space indentation, one trailing line feed. It validates
 * nothing; `readUpdateVerdict` is the check.
 */
export function serializeUpdateVerdict(verdict) {
  return serializeVerdict(verdict, VERDICT_KEYS);
}

/**
 * The update reader's form, as `readVerdictPair` takes one: the keys of
 * `verdict.json` in their order, the form of each key's value, and the
 * directory's name, as a pattern for a refusal and as the name of one verdict.
 */
const UPDATE_FORM_BEFORE_MEASURES = {
  keys: VERDICT_KEYS_BEFORE_MEASURES,
  fields: {
    ...FIELD_FORMS,
    schema: (value) => value === UPDATE_VERDICT_SCHEMA_BEFORE_MEASURES,
  },
  directoryPattern: "pr-<pullRequest>-<headSha>",
  directoryName: (verdict) => `pr-${verdict.pullRequest}-${verdict.headSha}`,
};
const UPDATE_FORM = {
  ...UPDATE_FORM_BEFORE_MEASURES,
  keys: VERDICT_KEYS,
  fields: FIELD_FORMS,
  // A verdict that names the earlier schema is held to the earlier form, whole.
  select: (verdict) =>
    verdict.schema === UPDATE_VERDICT_SCHEMA_BEFORE_MEASURES
      ? UPDATE_FORM_BEFORE_MEASURES
      : UPDATE_FORM,
};

/** At most `max` bytes of a regular file, opened without following a link; a longer file is `sizeCode`. */
function readBounded(path, max, sizeCode) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    refuse("file-type", `${basename(path)} cannot be opened as a regular file (${error.code})`);
  }
  try {
    if (!fstatSync(fd).isFile()) refuse("file-type", `${basename(path)} is not a regular file`);
    const buffer = Buffer.alloc(max + 1);
    let length = 0;
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > max) refuse(sizeCode, `${basename(path)} is over ${max} bytes`);
    }
    if (length === 0) refuse(sizeCode, `${basename(path)} is empty`);
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

/** The names present in `dir`, after refusing every entry that is not one of the two regular files. */
function listPair(dir) {
  let entries;
  try {
    // Resolved first: a trailing slash would make lstat follow a link.
    if (!lstatSync(resolve(dir)).isDirectory()) refuse("dir-unreadable", "not a directory");
    entries = readdirSync(resolve(dir), { withFileTypes: true });
  } catch (error) {
    if (error instanceof Refusal) throw error;
    refuse("dir-unreadable", `the directory cannot be listed (${error.code})`);
  }
  const names = entries.map((entry) => entry.name).sort();
  const extra = names.filter((name) => name !== VERDICT_FILE && name !== PATCH_FILE);
  if (extra.length > 0) {
    refuse("dir-entries", `${extra.length} entries besides ${VERDICT_FILE} and ${PATCH_FILE}`);
  }
  for (const entry of entries) {
    if (!entry.isFile()) refuse("file-type", `${entry.name} is not a regular file`);
  }
  if (!names.includes(VERDICT_FILE)) refuse("verdict-missing", `no ${VERDICT_FILE}`);
  return names;
}

function parseVerdict(bytes, given) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    refuse("verdict-encoding", `${VERDICT_FILE} starts with a byte-order mark`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    refuse("verdict-encoding", `${VERDICT_FILE} is not UTF-8`);
  }
  let verdict;
  try {
    verdict = JSON.parse(text);
  } catch {
    refuse("verdict-json", `${VERDICT_FILE} is not JSON`);
  }
  if (!isPlainObject(verdict)) refuse("verdict-json", `${VERDICT_FILE} is not one object`);
  const form = given.select?.(verdict) ?? given;
  if (!sameKeys(verdict, form.keys)) {
    refuse("verdict-keys", `the keys are not exactly ${form.keys.join(", ")} in that order`);
  }
  if (isPlainObject(verdict.patch) && !sameKeys(verdict.patch, PATCH_KEYS)) {
    refuse("verdict-keys", `the keys of patch are not exactly ${PATCH_KEYS.join(", ")}`);
  }
  if (isPlainObject(verdict.measures) && !sameKeys(verdict.measures, MEASURE_KEYS)) {
    refuse("verdict-keys", `the keys of measures are not exactly ${MEASURE_KEYS.join(", ")}`);
  }
  for (const key of form.keys) {
    if (!form.fields[key](verdict[key])) refuse("verdict-field", `${key} is outside its form`);
  }
  if (text !== serializeVerdict(verdict, form.keys)) {
    refuse("verdict-form", `${VERDICT_FILE} is not the canonical serialization of its value`);
  }
  return verdict;
}

const MODES = ["100644", "100755"];
const ZERO_SHA = "0".repeat(40);
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const NO_NEWLINE = "\\ No newline at end of file";
const INDEX_LINE = /^index ([0-9a-f]{40})\.\.([0-9a-f]{40})(?: (\d{6}))?$/;
const HUNK_LINE = /^@@ -\d{1,10}(?:,(\d{1,10}))? \+\d{1,10}(?:,(\d{1,10}))? @@(?: [\s\S]*)?$/;
const BINARY_HUNK_LINE = /^(?:literal|delta) (\d{1,10})$/;
const BASE85_LINE = /^[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]+$/;
const BASE85 =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";

/** The bytes of one base85 line of a binary patch, or null when a group is past 32 bits. */
function decodeBase85(line, byteCount) {
  const bytes = [];
  for (let offset = 1; offset < line.length; offset += 5) {
    let group = 0;
    for (const character of line.slice(offset, offset + 5)) {
      group = group * 85 + BASE85.indexOf(character);
    }
    if (group > 0xffffffff) return null;
    bytes.push(group >>> 24, (group >>> 16) & 0xff, (group >>> 8) & 0xff, group & 0xff);
  }
  return bytes.slice(0, byteCount);
}
// git writes a path unquoted only when it holds no quote and no backslash; a control byte is refused once decoded.
const QUOTE_OR_BACKSLASH = /["\\]/;

/** The path of a `diff --git` line, decoded; both sides must be the same unquoted path. */
function sectionPath(line, where) {
  if (line === undefined || !line.startsWith("diff --git ")) {
    refuse("patch-form", `${where}: expected a diff --git line`);
  }
  const rest = line.slice("diff --git ".length);
  const length = (rest.length - "a/ b/".length) / 2;
  const raw = Number.isInteger(length) && length > 0 ? rest.slice(2, 2 + length) : "";
  if (raw === "" || rest !== `a/${raw} b/${raw}`) {
    refuse("patch-path", `${where}: the two paths differ or are quoted`);
  }
  if (QUOTE_OR_BACKSLASH.test(raw)) {
    refuse("patch-path", `${where}: the path holds a quote or a backslash`);
  }
  let path;
  try {
    path = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw, "latin1"));
  } catch {
    refuse("patch-path", `${where}: the path is not UTF-8`);
  }
  if (UNPRINTABLE.test(path)) refuse("patch-path", `${where}: the path holds an unprintable`);
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === ".." || /^\.git$/i.test(segment)) {
      refuse("patch-path", `${where}: the path is absolute or has a .., . or .git segment`);
    }
  }
  return { raw, path };
}

/**
 * The paths a patch names, in its order, after every line has been placed in
 * the grammar. `bytes` is read as Latin-1 so that a line is its bytes: file
 * content may be anything, header lines are matched whole.
 */
function parsePatch(bytes) {
  if (bytes[bytes.length - 1] !== 0x0a) refuse("patch-form", "the last byte is not a line feed");
  const lines = bytes
    .subarray(0, bytes.length - 1)
    .toString("latin1")
    .split("\n");
  let at = 0;
  const where = () => `line ${at + 1}`;
  const mode = (value) => {
    if (!MODES.includes(value)) refuse("patch-mode", `${where()}: file mode ${value}`);
  };
  const take = (pattern, what) => {
    const match = pattern.exec(lines[at] ?? "");
    if (!match) refuse("patch-form", `${where()}: expected ${what}`);
    at += 1;
    return match;
  };

  function textHunk() {
    const [, oldCount, newCount] = take(HUNK_LINE, "a hunk header");
    let oldLeft = oldCount === undefined ? 1 : Number(oldCount);
    let newLeft = newCount === undefined ? 1 : Number(newCount);
    if (oldLeft + newLeft === 0) refuse("patch-form", `${where()}: a hunk of no lines`);
    let afterContent = false;
    while (oldLeft > 0 || newLeft > 0) {
      const line = lines[at];
      const sign = line === undefined ? "" : line[0];
      if (sign === " ") {
        oldLeft -= 1;
        newLeft -= 1;
      } else if (sign === "-") {
        oldLeft -= 1;
      } else if (sign === "+") {
        newLeft -= 1;
      } else if (line !== NO_NEWLINE || !afterContent) {
        refuse("patch-form", `${where()}: not a line of the hunk`);
      }
      if (oldLeft < 0 || newLeft < 0) refuse("patch-form", `${where()}: past the hunk's count`);
      afterContent = line !== NO_NEWLINE;
      at += 1;
    }
    if (lines[at] === NO_NEWLINE) at += 1;
  }

  let inflatedLeft = PATCH_INFLATED_MAX_BYTES;
  function binaryHunk() {
    const declared = Number((BINARY_HUNK_LINE.exec(lines[at] ?? "") ?? [])[1]);
    if (declared > inflatedLeft) {
      refuse(
        "patch-inflated",
        `${where()}: the binary hunks declare over ${PATCH_INFLATED_MAX_BYTES} bytes`,
      );
    }
    take(BINARY_HUNK_LINE, "literal or delta");
    inflatedLeft -= declared;
    const deflated = [];
    while (lines[at] !== "") {
      const [line] = take(BASE85_LINE, "a base85 line");
      const code = line.charCodeAt(0);
      const byteCount = code <= 0x5a ? code - 0x40 : code - 0x60 + 26;
      const bytes =
        line.length - 1 === Math.ceil(byteCount / 4) * 5 ? decodeBase85(line, byteCount) : null;
      if (bytes === null) {
        at -= 1;
        refuse("patch-form", `${where()}: a base85 line of the wrong length or value`);
      }
      deflated.push(...bytes);
    }
    let inflated = -1;
    try {
      // One byte past the declared length, itself within the fixed ceiling: a longer stream fails here.
      inflated = inflateSync(Buffer.from(deflated), { maxOutputLength: declared + 1 }).length;
    } catch {}
    if (inflated !== declared) {
      refuse("patch-form", `${where()}: a binary hunk that does not inflate to its length`);
    }
    at += 1;
  }

  const paths = [];
  while (at < lines.length) {
    const { raw, path } = sectionPath(lines[at], where());
    if (paths.includes(path)) refuse("patch-path", `${where()}: a path named twice`);
    paths.push(path);
    at += 1;

    let kind = "modify";
    let modeChanged = false;
    const added = /^new file mode (\d{6})$/.exec(lines[at] ?? "");
    const deleted = /^deleted file mode (\d{6})$/.exec(lines[at] ?? "");
    const oldMode = /^old mode (\d{6})$/.exec(lines[at] ?? "");
    if (added || deleted) {
      kind = added ? "add" : "delete";
      mode((added ?? deleted)[1]);
      at += 1;
    } else if (oldMode) {
      mode(oldMode[1]);
      at += 1;
      const newMode = /^new mode (\d{6})$/.exec(lines[at] ?? "");
      if (!newMode) refuse("patch-form", `${where()}: expected new mode`);
      mode(newMode[1]);
      at += 1;
      modeChanged = true;
    }

    const index = INDEX_LINE.exec(lines[at] ?? "");
    if (!index) {
      if (!modeChanged) refuse("patch-form", `${where()}: expected an index line`);
      continue;
    }
    const [, oldSha, newSha, indexMode] = index;
    if (indexMode !== undefined) mode(indexMode);
    // The index line carries a mode exactly when no other header line does.
    const wantsMode = kind === "modify" && !modeChanged;
    if (
      (indexMode !== undefined) !== wantsMode ||
      oldSha === newSha ||
      (oldSha === ZERO_SHA) !== (kind === "add") ||
      (newSha === ZERO_SHA) !== (kind === "delete")
    ) {
      refuse("patch-form", `${where()}: an index line that does not fit its section`);
    }
    at += 1;

    if (lines[at] === "GIT binary patch") {
      at += 1;
      binaryHunk();
      binaryHunk();
    } else if (lines[at]?.startsWith("--- ")) {
      // git ends a name that holds a space with a tab.
      const tab = raw.includes(" ") ? "\t" : "";
      const oldLabel = kind === "add" ? "--- /dev/null" : `--- a/${raw}${tab}`;
      const newLabel = kind === "delete" ? "+++ /dev/null" : `+++ b/${raw}${tab}`;
      if (lines[at] !== oldLabel || lines[at + 1] !== newLabel) {
        refuse("patch-form", `${where()}: the ---/+++ lines do not name the section's path`);
      }
      at += 2;
      textHunk();
      while (lines[at]?.startsWith("@@ ")) textHunk();
    } else if ((kind === "add" ? newSha : kind === "delete" ? oldSha : "") !== EMPTY_BLOB) {
      // Only adding or deleting an empty file has neither hunks nor a binary patch.
      refuse("patch-form", `${where()}: expected hunks or a binary patch`);
    }
  }
  return paths;
}

/**
 * Reads the pair in `dir` and checks its whole form, for the form of
 * `verdict.json` that `form` describes. Both forms name the verdict that
 * carries a patch `fixed`.
 *
 * @param {string} dir the pair's directory
 * @param {{keys: string[], fields: Record<string, (value: unknown) => boolean>,
 *   directoryPattern: string, directoryName: (verdict: object) => string,
 *   select?: (verdict: object) => object}} form `select` is handed the parsed
 *   object and returns the form it is held to, when a reader takes two
 *   forms; both forms name their directory alike.
 * @returns {{ ok: true, verdict: object, patchBytes: Buffer | null, patchPaths: string[] }
 *   | { ok: false, code: string, reason: string }}
 */
export function readVerdictPair(dir, form) {
  try {
    const names = listPair(dir);
    const verdict = parseVerdict(
      readBounded(join(dir, VERDICT_FILE), VERDICT_MAX_BYTES, "verdict-size"),
      form,
    );
    if (basename(resolve(dir)) !== form.directoryName(verdict)) {
      refuse("dir-name", `the directory is not named ${form.directoryPattern}`);
    }
    const hasPatch = names.includes(PATCH_FILE);
    if ((verdict.verdict === "fixed") !== hasPatch || (verdict.patch !== null) !== hasPatch) {
      refuse(
        "pair-mismatch",
        `verdict ${verdict.verdict}, ${verdict.patch === null ? "no patch record" : "a patch record"}, ${hasPatch ? "a" : "no"} ${PATCH_FILE}`,
      );
    }
    if (!hasPatch) return { ok: true, verdict, patchBytes: null, patchPaths: [] };
    const patchBytes = readBounded(join(dir, PATCH_FILE), PATCH_MAX_BYTES, "patch-size");
    const sha256 = createHash("sha256").update(patchBytes).digest("hex");
    if (patchBytes.length !== verdict.patch.bytes || sha256 !== verdict.patch.sha256) {
      refuse("patch-digest", `${PATCH_FILE} is not the bytes ${VERDICT_FILE} records`);
    }
    return { ok: true, verdict, patchBytes, patchPaths: parsePatch(patchBytes) };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, code: error.code, reason: error.message };
    throw error;
  }
}

/**
 * Reads the pair in `dir` and checks its whole form.
 *
 * @param {string} dir the directory `pr-<pullRequest>-<headSha>`
 * @returns {{ ok: true, verdict: object, patchBytes: Buffer | null, patchPaths: string[] }
 *   | { ok: false, code: string, reason: string }}
 *   `verdict` is the parsed `verdict.json`: the ten keys, or the nine of
 *   the form before `measures`. For `fixed`, `patchBytes` is
 *   `fix.patch` as read and `patchPaths` the paths it changes, in its order;
 *   for the other two verdicts they are `null` and `[]`. A refusal's `code` is
 *   one of `REFUSAL_CODES` and its `reason` one line. An error while reading
 *   an open file (a failing disk) is thrown, not returned.
 */
export function readUpdateVerdict(dir) {
  return readVerdictPair(dir, UPDATE_FORM);
}
