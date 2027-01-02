// update-verdict.mjs: the form of the pair an isolated update reader hands out.
// The valid patches are written by the real git with the production command,
// so the grammar
// is held to its emitter; the refused ones are that output with one thing
// wrong, or a hand-written section for what git itself would never write.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { deflateSync } from "node:zlib";
import { gitFixtureEnv } from "./git-fixture-env.mjs";
import {
  MEASURE_KEYS,
  MEASURE_MAX,
  REFUSAL_CODES,
  readUpdateVerdict,
  serializeUpdateVerdict,
  UPDATE_VERDICT_SCHEMA,
  VERDICT_KEYS,
} from "./update-verdict.mjs";

const DIFF = [
  "-c",
  "core.quotePath=false",
  "diff",
  "--cached",
  "--binary",
  "--full-index",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "HEAD",
];
const GIT_ENV = gitFixtureEnv({
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

let parent;
let cases = 0;
before(() => {
  parent = mkdtempSync(join(tmpdir(), "mw-update-verdict-"));
});
after(() => rmSync(parent, { recursive: true, force: true }));

const git = (cwd, args) => execFileSync("git", args, { cwd, env: GIT_ENV, maxBuffer: 1 << 24 });

function put(root, path, content, mode) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
  if (mode !== undefined) chmodSync(join(root, path), mode);
}

/** A one-commit repository holding `base`, then `change(root)` staged: its head, its patch, its paths. */
function repository(base, change) {
  cases += 1;
  const root = join(parent, `repo-${cases}`);
  mkdirSync(root);
  git(root, ["init", "--quiet", "--object-format=sha1", "--initial-branch=main"]);
  for (const [path, content] of Object.entries(base)) put(root, path, content);
  git(root, ["add", "--all"]);
  git(root, ["commit", "--quiet", "--allow-empty", "--message", "base"]);
  change(root);
  git(root, ["add", "--all"]);
  const patch = git(root, DIFF);
  const paths = git(root, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "-z",
  ])
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  return { root, patch, paths, headSha: git(root, ["rev-parse", "HEAD"]).toString().trim() };
}

// Written by code point, so that the source holds no invisible character.
const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);
const ZERO_WIDTH_JOINER = String.fromCodePoint(0x200d);
const NEXT_LINE = String.fromCodePoint(0x85);
const ESCAPE = String.fromCodePoint(0x1b);
const LONE_SURROGATE = String.fromCharCode(0xd800);
const E_ACUTE = String.fromCodePoint(0xe9);

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const MEASURES = { agentSeconds: 612, modelRequests: 41, registryRequests: 2380 };
const baseVerdict = (overrides = {}) => ({
  schema: "matchwire.update-verdict/2",
  repository: "matchwire/matchwire",
  pullRequest: 7096,
  branch: "renovate/react-router-monorepo",
  headSha: HEAD_SHA,
  verdict: "merge-as-is",
  reason: "The lockfile and the checks agree.\nOnly dependencies changed.",
  patch: null,
  measures: MEASURES,
  producedAt: "2026-12-15T00:00:00Z",
  ...overrides,
});
/** A verdict of the form before `measures`, and its bytes as that form's sealing stage wrote them. */
const verdictBeforeMeasures = (overrides = {}) => {
  const { measures, ...rest } = baseVerdict(overrides);
  return { ...rest, schema: "matchwire.update-verdict/1" };
};
const canonical = (value) => `${JSON.stringify(value, null, 2)}\n`;
const patchRecord = (bytes) => ({
  file: "fix.patch",
  sha256: createHash("sha256").update(bytes).digest("hex"),
  bytes: bytes.length,
});
const fixedVerdict = (patch, overrides = {}) =>
  baseVerdict({ verdict: "fixed", patch: patchRecord(patch), ...overrides });

/**
 * Writes a pair and returns its directory. `text` replaces the serialized
 * verdict, `name` the directory's name, `files` adds entries beside the pair.
 */
function seal(verdict, { patch, text, name, files = {} } = {}) {
  cases += 1;
  const dir = join(parent, `case-${cases}`, name ?? `pr-${verdict.pullRequest}-${verdict.headSha}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "verdict.json"), text ?? serializeUpdateVerdict(verdict));
  if (patch !== undefined) writeFileSync(join(dir, "fix.patch"), patch);
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  return dir;
}

function assertRefused(dir, code, reasonPattern) {
  const result = readUpdateVerdict(dir);
  assert.equal(result.ok, false, `accepted: ${JSON.stringify(result.verdict)}`);
  assert.equal(result.code, code, result.reason);
  assert.ok(REFUSAL_CODES.includes(result.code));
  assert.doesNotMatch(result.reason, /[\r\n]/, "the reason is one line");
  if (reasonPattern) assert.match(result.reason, reasonPattern);
  assert.deepEqual(Object.keys(result), ["ok", "code", "reason"]);
}

/** A text section for one new file, as git writes it. */
const addSection = (path, mode = "100644") =>
  `diff --git a/${path} b/${path}\nnew file mode ${mode}\nindex ${"0".repeat(40)}..${"1".repeat(40)}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;
/** The UTF-8 bytes of `text`, as the Latin-1 string the patch fixtures are written in. */
const utf8 = (text) => Buffer.from(text, "utf8").toString("latin1");
const refusedPatch = (text, code, reasonPattern) => {
  const patch = Buffer.from(text, "latin1");
  assertRefused(seal(fixedVerdict(patch), { patch }), code, reasonPattern);
};

test("a verdict with no patch is read back as the ten keys, and serializes in their order", () => {
  for (const verdict of [baseVerdict(), baseVerdict({ verdict: "do-not-merge" })]) {
    const result = readUpdateVerdict(seal(verdict));
    assert.deepEqual(result, { ok: true, verdict, patchBytes: null, patchPaths: [] });
    assert.deepEqual(Object.keys(result.verdict), VERDICT_KEYS);
  }
  const text = serializeUpdateVerdict(baseVerdict());
  assert.equal(UPDATE_VERDICT_SCHEMA, "matchwire.update-verdict/2");
  assert.ok(text.startsWith('{\n  "schema": "matchwire.update-verdict/2",\n  "repository"'));
  assert.ok(
    text.endsWith(
      '  "patch": null,\n  "measures": {\n    "agentSeconds": 612,\n    "modelRequests": 41,\n    "registryRequests": 2380\n  },\n  "producedAt": "2026-12-15T00:00:00Z"\n}\n',
    ),
  );
  // Whatever order the object was built in, the three measures are written in theirs.
  const { agentSeconds, modelRequests, registryRequests } = MEASURES;
  const shuffled = baseVerdict({ measures: { registryRequests, agentSeconds, modelRequests } });
  assert.equal(serializeUpdateVerdict(shuffled), text);
  // A trailing slash on the directory changes nothing.
  assert.equal(readUpdateVerdict(`${seal(baseVerdict())}/`).ok, true);
});

test("fixed: every kind of section the diff command writes is read, names git's own paths and applies to the head", () => {
  const { root, patch, paths, headSha } = repository(
    {
      "text.txt": "a\nb\nc\n",
      "no-newline.txt": "x",
      "crlf.txt": "one\r\ntwo\r\n",
      "with space.txt": "space\n",
      "résumé/café.txt": "j\n",
      "binary.bin": Buffer.from([0, 1, 2, 3]),
      "gone.txt": "gone\n",
      "gone.bin": Buffer.from([0, 9]),
      "gone-empty": "",
      "mode.sh": "m\n",
      "mode-and-content.sh": "m\n",
      "emptied.txt": "e\n",
    },
    (repo) => {
      put(repo, "text.txt", "a\nB\nc\ndiff --git a/in b/in\n--- a/in\n+++ b/out\n");
      put(repo, "no-newline.txt", "y");
      put(repo, "crlf.txt", "one\r\n2\r\n");
      put(repo, "with space.txt", "space 2\n");
      put(repo, "résumé/café.txt", "k\n");
      put(repo, "binary.bin", Buffer.from([0, 1, 2, 4]));
      for (const path of ["gone.txt", "gone.bin", "gone-empty"]) unlinkSync(join(repo, path));
      chmodSync(join(repo, "mode.sh"), 0o755);
      put(repo, "mode-and-content.sh", "m2\n", 0o755);
      put(repo, "emptied.txt", "");
      put(repo, "new/deep/file.txt", "n\n");
      put(repo, "new-empty", "");
      put(repo, "new.bin", Buffer.from([0, 7]));
      put(repo, ".github/workflows/x.yml", "on: push\n");
    },
  );
  const dir = seal(fixedVerdict(patch, { headSha }), { patch });
  const result = readUpdateVerdict(dir);
  assert.equal(result.ok, true, result.reason);
  assert.equal(paths.length, 16, paths.join(" "));
  assert.deepEqual(result.patchPaths, paths);
  assert.ok(result.patchBytes.equals(patch));
  assert.equal(result.verdict.patch.bytes, patch.length);
  git(root, ["reset", "--quiet", "--hard", "HEAD"]);
  git(root, ["apply", "--check", "--index", join(dir, "fix.patch")]);
});

test("the ten keys: one missing, one extra, a changed order and other keys of patch or of measures are refused", () => {
  const { producedAt, ...missing } = baseVerdict();
  const { schema, ...rest } = baseVerdict();
  const record = patchRecord(Buffer.from(addSection("x"), "latin1"));
  const { sha256, ...noDigest } = record;
  for (const value of [
    missing,
    { ...baseVerdict(), note: "x" },
    { ...rest, schema },
    baseVerdict({ patch: {} }),
    baseVerdict({ patch: noDigest }),
    baseVerdict({ patch: { ...record, mode: "100644" } }),
    baseVerdict({ patch: { file: record.file, bytes: record.bytes, sha256 } }),
    baseVerdict({ measures: {} }),
    baseVerdict({ measures: { agentSeconds: 612, modelRequests: 41 } }),
    baseVerdict({ measures: { ...MEASURES, commands: 3 } }),
    baseVerdict({ measures: { modelRequests: 41, agentSeconds: 612, registryRequests: 2380 } }),
  ]) {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    assertRefused(seal(baseVerdict(), { text }), "verdict-keys");
  }
  assert.equal(producedAt, baseVerdict().producedAt);
});

test("each value has one form, and a value outside it is refused by its key's name", () => {
  const patch = Buffer.from(addSection("x"), "latin1");
  const record = patchRecord(patch);
  const outside = {
    schema: ["matchwire.update-verdict/3", "matchwire.error-verdict/2", 1],
    repository: ["matchwire", "matchwire/matchwire/x", "-a/b", "a/..", "a/b c", 7],
    pullRequest: [0, -1, 1.5, "7096", 2 ** 53],
    branch: [
      "feature/sample",
      "renovate",
      "renovate/",
      "renovate/../main",
      "renovate/a..b",
      "renovate/a b",
      "renovate/a//b",
      "renovate/x.lock",
      "renovate/.x",
      "renovate/x.",
      `renovate/${"a".repeat(250)}`,
    ],
    headSha: [HEAD_SHA.toUpperCase(), HEAD_SHA.slice(1), `${HEAD_SHA}0`, 1],
    verdict: ["approve", "Fixed", "", null],
    reason: [
      "",
      "x".repeat(2001),
      "a\rb",
      "a\tb",
      `a${NEXT_LINE}b`,
      `a${ESCAPE}[31mb`,
      `a${LINE_SEPARATOR}b`,
      `a${RIGHT_TO_LEFT_OVERRIDE}b`,
      `a${LONE_SURROGATE}b`,
      7,
    ],
    patch: [
      [],
      "fix.patch",
      { ...record, file: "other.patch" },
      { ...record, file: "../fix.patch" },
      { ...record, sha256: record.sha256.toUpperCase() },
      { ...record, bytes: 0 },
      { ...record, bytes: 1_048_577 },
    ],
    measures: [
      null,
      [],
      "612",
      ...MEASURE_KEYS.flatMap((key) =>
        [-1, 1.5, "7", null, MEASURE_MAX + 1, 2 ** 53].map((value) => ({
          ...MEASURES,
          [key]: value,
        })),
      ),
    ],
    producedAt: [
      "2026-12-15T00:00:00.000Z",
      "2026-12-15T09:00:00+09:00",
      "2026-12-15 00:00:00Z",
      "2026-02-30T00:00:00Z",
      "2026-12-15T24:00:00Z",
      1765756800,
    ],
  };
  assert.deepEqual(Object.keys(outside), VERDICT_KEYS);
  for (const [key, values] of Object.entries(outside)) {
    for (const value of values) {
      const verdict = baseVerdict({ [key]: value });
      // The directory keeps the valid name: the field is what is wrong here.
      const name = `pr-7096-${HEAD_SHA}`;
      const text = `${JSON.stringify(verdict, null, 2)}\n`;
      assertRefused(seal(verdict, { name, text }), "verdict-field", new RegExp(`^${key} `));
    }
  }
  // The widest values still inside the forms.
  const widest = baseVerdict({
    repository: "a/.github",
    pullRequest: 1,
    branch: "renovate/major-7-react_router.x/y",
    reason: "😀".repeat(2000),
    measures: { agentSeconds: 0, modelRequests: MEASURE_MAX, registryRequests: 0 },
  });
  assert.equal(readUpdateVerdict(seal(widest)).ok, true);
});

test("the form before measures is still read, by its schema, as its nine keys and its own canonical bytes", () => {
  const earlier = verdictBeforeMeasures({ verdict: "do-not-merge" });
  const result = readUpdateVerdict(seal(earlier, { text: canonical(earlier) }));
  assert.deepEqual(result, { ok: true, verdict: earlier, patchBytes: null, patchPaths: [] });
  assert.deepEqual(
    Object.keys(result.verdict),
    VERDICT_KEYS.filter((key) => key !== "measures"),
  );

  const patch = Buffer.from(addSection("x"), "latin1");
  const fixed = verdictBeforeMeasures({ verdict: "fixed", patch: patchRecord(patch) });
  const withPatch = readUpdateVerdict(seal(fixed, { patch, text: canonical(fixed) }));
  assert.equal(withPatch.ok, true, withPatch.reason);
  assert.deepEqual(withPatch.patchPaths, ["x"]);

  // Each schema goes with its own keys and with no other's.
  const { measures, ...nineKeys } = baseVerdict();
  const { producedAt, ...rest } = earlier;
  for (const value of [
    nineKeys,
    { ...rest, measures: MEASURES, producedAt },
    { ...earlier, measures: MEASURES },
  ]) {
    assertRefused(seal(earlier, { text: canonical(value) }), "verdict-keys");
  }
  assert.deepEqual(measures, MEASURES);
  assertRefused(
    seal(earlier, { text: canonical({ ...earlier, pullRequest: 0 }) }),
    "verdict-field",
    /^pullRequest /,
  );
  assertRefused(seal(earlier, { text: `${JSON.stringify(earlier)}\n` }), "verdict-form");
  assertRefused(seal(earlier, { name: "pr-1-x", text: canonical(earlier) }), "dir-name");
});

test("verdict.json is the canonical bytes: a repeated key, other spacing, a missing or doubled final line feed are refused", () => {
  const canonical = serializeUpdateVerdict(baseVerdict());
  const repeated = canonical.replace('  "reason"', '  "verdict": "do-not-merge",\n  "reason"');
  assert.equal(JSON.parse(repeated).verdict, "do-not-merge", "a parser reads the last one");
  for (const text of [
    repeated,
    `${JSON.stringify(baseVerdict())}\n`,
    canonical.slice(0, -1),
    `${canonical}\n`,
    canonical.replace("7096", "7096.0"),
    canonical.replace("renovate/react", "renovate\\u002freact"),
    canonical.replaceAll("\n", "\r\n"),
  ]) {
    assertRefused(seal(baseVerdict(), { text }), "verdict-form");
  }
});

test("verdict.json as bytes: over 16 KiB, empty, a byte-order mark, bytes that are not UTF-8, not JSON, not an object", () => {
  const canonical = serializeUpdateVerdict(baseVerdict());
  const padded = canonical.padEnd(16 * 1024 + 1, " ");
  assertRefused(seal(baseVerdict(), { text: padded }), "verdict-size");
  assertRefused(seal(baseVerdict(), { text: "" }), "verdict-size");
  assertRefused(
    seal(baseVerdict(), { text: `${BYTE_ORDER_MARK}${canonical}` }),
    "verdict-encoding",
  );
  const latin1 = Buffer.from(canonical.replace("agree", `agr${E_ACUTE}e`), "latin1");
  assertRefused(seal(baseVerdict(), { text: latin1 }), "verdict-encoding");
  assertRefused(seal(baseVerdict(), { text: "{" }), "verdict-json");
  for (const text of ["[]\n", "null\n", '"fixed"\n']) {
    assertRefused(seal(baseVerdict(), { text }), "verdict-json");
  }
});

test("the directory: a missing one, a file, a link to one, a wrong name, an extra entry, a link or a directory in place of a file", () => {
  assertRefused(join(parent, "absent", `pr-7096-${HEAD_SHA}`), "dir-unreadable");
  const real = seal(baseVerdict());
  assertRefused(join(real, "verdict.json"), "dir-unreadable");
  const link = join(dirname(real), "link");
  symlinkSync(real, link);
  for (const spelling of [link, `${link}/`, `${link}/.`]) assertRefused(spelling, "dir-unreadable");

  assertRefused(seal(baseVerdict(), { name: `pr-7097-${HEAD_SHA}` }), "dir-name");
  assertRefused(seal(baseVerdict(), { name: "out" }), "dir-name");
  assertRefused(seal(baseVerdict(), { files: { "notes.txt": "x" } }), "dir-entries");
  assertRefused(seal(baseVerdict(), { files: { ".verdict.json.swp": "" } }), "dir-entries");

  const noVerdict = seal(baseVerdict());
  unlinkSync(join(noVerdict, "verdict.json"));
  assertRefused(noVerdict, "verdict-missing");
  const linked = seal(baseVerdict());
  unlinkSync(join(linked, "verdict.json"));
  symlinkSync(join(real, "verdict.json"), join(linked, "verdict.json"));
  assertRefused(linked, "file-type");
  const patchIsDirectory = seal(baseVerdict({ verdict: "fixed" }));
  mkdirSync(join(patchIsDirectory, "fix.patch"));
  assertRefused(patchIsDirectory, "file-type");
});

test("the verdict and the patch go together: fixed without a patch, and another verdict with one, are refused", () => {
  const patch = Buffer.from(addSection("x"), "latin1");
  assertRefused(seal(fixedVerdict(patch)), "pair-mismatch");
  assertRefused(seal(baseVerdict({ verdict: "fixed" }), { patch }), "pair-mismatch");
  assertRefused(seal(baseVerdict(), { patch }), "pair-mismatch");
  assertRefused(seal(baseVerdict({ verdict: "do-not-merge" }), { patch }), "pair-mismatch");
  assertRefused(seal(baseVerdict({ patch: patchRecord(patch) })), "pair-mismatch");
  assertRefused(seal(baseVerdict({ patch: patchRecord(patch) }), { patch }), "pair-mismatch");
});

test("fix.patch as bytes: empty, over 1 MiB, another length and another SHA-256 than the recorded ones", () => {
  const patch = Buffer.from(addSection("x"), "latin1");
  assertRefused(seal(fixedVerdict(patch), { patch: "" }), "patch-size");
  const head = addSection("big").replace("@@ -0,0 +1 @@\n+x\n", "@@ -0,0 +1,2 @@\n");
  const atLimit = Buffer.from(`${head}+${"a".repeat(1_048_576 - head.length - 4)}\n+\n`, "latin1");
  assert.equal(atLimit.length, 1_048_576);
  assert.equal(readUpdateVerdict(seal(fixedVerdict(atLimit), { patch: atLimit })).ok, true);
  const over = Buffer.alloc(1_048_577, "a");
  assertRefused(seal(fixedVerdict(patch), { patch: over }), "patch-size");
  const longer = Buffer.concat([patch, Buffer.from(addSection("y"), "latin1")]);
  assertRefused(seal(fixedVerdict(patch), { patch: longer }), "patch-digest");
  const flipped = Buffer.from(patch.toString("latin1").replace("+x\n", "+y\n"), "latin1");
  assert.equal(flipped.length, patch.length);
  assertRefused(seal(fixedVerdict(patch), { patch: flipped }), "patch-digest");
});

test("a path outside the tree's own files is refused, and so are two different paths, a quoted path and a path named twice", () => {
  for (const path of [
    "../outside",
    "a/../../outside",
    "/etc/passwd",
    ".git/config",
    "sub/.GIT/hooks/pre-commit",
    "./x",
    "a//b",
    "trailing/",
    'quo"te',
    "back\\slash",
    `${utf8(`a${ZERO_WIDTH_JOINER}`)}/x`,
    utf8(`a${LINE_SEPARATOR}b`),
    `caf${E_ACUTE}`, // one Latin-1 byte, which is not UTF-8
  ]) {
    refusedPatch(addSection(path), "patch-path");
  }
  refusedPatch(addSection("x").replace("b/x\n", "b/y\n"), "patch-path", /differ or are quoted/);
  refusedPatch(`${addSection("x")}${addSection("x")}`, "patch-path", /named twice/);
  // What git writes for a name that holds a quote or a line feed.
  for (const name of ['q"uote.txt', "line\nfeed.txt", "back\\slash.txt"]) {
    const { patch } = repository({}, (repo) => put(repo, name, "q\n"));
    assert.match(patch.toString("latin1"), /^diff --git "a\//);
    assertRefused(seal(fixedVerdict(patch), { patch }), "patch-path", /differ or are quoted/);
  }
});

test("a symbolic link, a submodule and any mode but 100644 and 100755 are refused wherever the mode is written", () => {
  const { patch } = repository({ "target.txt": "t\n" }, (repo) => {
    symlinkSync("target.txt", join(repo, "link"));
  });
  assert.match(patch.toString("latin1"), /\nnew file mode 120000\n/);
  assertRefused(seal(fixedVerdict(patch), { patch }), "patch-mode", /120000/);
  refusedPatch(addSection("vendor/dep", "160000"), "patch-mode", /160000/);
  refusedPatch(addSection("x", "100600"), "patch-mode");
  refusedPatch(addSection("x").replace("new file", "deleted file"), "patch-form");
  refusedPatch(
    "diff --git a/x b/x\nold mode 100644\nnew mode 120000\n",
    "patch-mode",
    /line 3: file mode 120000/,
  );
  refusedPatch(
    `diff --git a/x b/x\nindex ${"1".repeat(40)}..${"2".repeat(40)} 120000\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n`,
    "patch-mode",
  );
});

test("a line that belongs to no section is refused, where git would read a second patch at another path", () => {
  const smuggled = `${addSection("docs/note.md")}--- a/justfile\n+++ b/justfile\n@@ -0,0 +1 @@\n+x\n`;
  cases += 1;
  const scratch = join(parent, `scratch-${cases}`);
  mkdirSync(scratch);
  writeFileSync(join(scratch, "smuggled.patch"), smuggled);
  const seen = git(scratch, ["apply", "--numstat", "smuggled.patch"]).toString();
  assert.match(seen, /\tdocs\/note\.md\n/);
  assert.match(seen, /\tjustfile\n/, "git reads the headerless pair as a patch of its own");
  refusedPatch(smuggled, "patch-form", /^line 8: expected a diff --git line$/);
});

test("a patch outside the grammar of the diff command is refused: one wrong thing in a section git wrote", () => {
  const section = addSection("x");
  const modify = `diff --git a/x b/x\nindex ${"1".repeat(40)}..${"2".repeat(40)} 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@ heading\n a\n-b\n+c\n`;
  const binary = `diff --git a/x b/x\nindex ${"1".repeat(40)}..${"2".repeat(40)} 100644\nGIT binary patch\nliteral 7\nOcmZQzWJ=1+GXeku=mBp4\n\nliteral 6\nNcmZQzWJ=1+0{{Yf0X+Z!\n\n`;
  for (const accepted of [section, modify, binary, `${modify}${binary.replaceAll("/x", "/y")}`]) {
    const patch = Buffer.from(accepted, "latin1");
    assert.equal(readUpdateVerdict(seal(fixedVerdict(patch), { patch })).ok, true, accepted);
  }
  const wrong = [
    section.slice(0, -1), // no final line feed
    `\n${section}`,
    `From 0123 Mon Sep 17 00:00:00 2001\n${section}`,
    `${section}\n`,
    `${section}-- \n2.50.1\n`,
    section.replace("@@ -0,0 +1 @@", "@@ -0,0 +1,2 @@"), // the hunk ends early
    section.replace("+x\n", "+x\n+y\n"), // a line past the count
    section.replace("@@ -0,0 +1 @@", "@@ -0,0 +0,0 @@"),
    section.replace("+x\n", "\n"),
    section.replace("+x\n", "\\ No newline at end of file\n"),
    section.replace("+x\n", "+x\n\\ No newline at end of file\n\\ No newline at end of file\n"),
    section.replace("+x\n", "+x\n\\ no newline\n"),
    section.replace("\n--- /dev/null", "\r\n--- /dev/null"),
    section.replace("+++ b/x", "+++ b/y"),
    section.replace("--- /dev/null", "--- a/x"),
    section.replace(/index 0{40}/, `index ${"3".repeat(40)}`),
    section.replace(/index .*\n/, ""),
    section.replace(/index (.*)\n/, "index $1 100644\n"),
    section.replace(/0{40}\.\.1{40}/, `${"0".repeat(64)}..${"1".repeat(64)}`),
    section.replace("new file mode 100644\n", "new file mode 100644\nsimilarity index 90%\n"),
    section.slice(0, section.indexOf("--- ")), // an added file with content and no hunks
    modify.replace(" 100644\n", "\n"),
    modify.replace("index ", "rename from w\nrename to x\nindex "),
    modify.replace(/2{40}/, "1".repeat(40)),
    modify.replace("--- a/x\n", "--- a/x\t\n"),
    `diff --git a/x b/x\nold mode 100644\nindex ${"1".repeat(40)}..${"2".repeat(40)}\n`,
    binary.replace("\n\nliteral 6\nNcmZQzWJ=1+0{{Yf0X+Z!\n\n", "\n\n"), // one hunk of the two
    binary.replace("literal 7", "literal seven"),
    binary.replace("literal 7", "literal 8"), // inflates to another length
    binary.replace("OcmZQzWJ=1+GXeku=mBp4", "OAAAAAAAAAAAAAAAAAAAA"), // not a zlib stream
    binary.replace("NcmZQzWJ=1+0{{Yf0X+Z!", "NcmZQzWJ=1+}Kokg0X+Z!"), // the same group plus 2^32
    binary.replace("OcmZQzWJ=1+GXeku=mBp4", "OcmZQzWJ=1+GXeku=mBp400000"), // a group past the line's length
    binary.replace("OcmZQzWJ=1+GXeku=mBp4\n", ""), // a hunk of no data
    binary.replace("OcmZQz", "OcmZQ"),
    binary.replace("OcmZQz", "Ocm Qz"),
    binary.replace("GIT binary patch\n", "Binary files a/x and b/x differ\n"),
  ];
  for (const text of wrong) refusedPatch(text, "patch-form");
});

const BASE85 =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";
/** One hunk of a binary patch for `length` zero bytes, as git writes it: 52 bytes a line. */
function zeroHunk(length) {
  const deflated = deflateSync(Buffer.alloc(length));
  let text = `literal ${length}\n`;
  for (let offset = 0; offset < deflated.length; offset += 52) {
    const chunk = deflated.subarray(offset, offset + 52);
    text += String.fromCharCode(
      chunk.length <= 26 ? 0x40 + chunk.length : 0x60 + chunk.length - 26,
    );
    for (let at = 0; at < chunk.length; at += 4) {
      let group = 0;
      for (let byte = 0; byte < 4; byte += 1) group = group * 256 + (chunk[at + byte] ?? 0);
      let digits = "";
      for (let digit = 0; digit < 5; digit += 1) {
        digits = BASE85[group % 85] + digits;
        group = Math.floor(group / 85);
      }
      text += digits;
    }
    text += "\n";
  }
  return `${text}\n`;
}
const zeroSection = (path, forward, reverse) =>
  `diff --git a/${path} b/${path}\nindex ${"1".repeat(40)}..${"2".repeat(40)} 100644\nGIT binary patch\n${zeroHunk(forward)}${zeroHunk(reverse)}`;

test("the binary hunks of one patch inflate to 16 MiB at most, counted together from what each declares", () => {
  const limit = 16 * 1_048_576;
  const half = limit / 2;
  const atLimit = Buffer.from(zeroSection("a.bin", half, 1) + zeroSection("b.bin", half - 1, 0));
  assert.ok(atLimit.length < 100_000, "the patch itself is small");
  const accepted = readUpdateVerdict(seal(fixedVerdict(atLimit), { patch: atLimit }));
  assert.deepEqual(accepted.patchPaths, ["a.bin", "b.bin"], accepted.reason);
  // One hunk over the ceiling by itself, and four that pass it only together.
  refusedPatch(zeroSection("a.bin", limit + 1, 0), "patch-inflated", /^line 4: /);
  refusedPatch(zeroSection("a.bin", half, 1) + zeroSection("b.bin", half, 0), "patch-inflated");
  // The declared length is what is counted, before anything is inflated.
  refusedPatch(
    zeroSection("a.bin", 1, 0).replace("literal 1\n", `literal ${limit + 1}\n`),
    "patch-inflated",
  );
});
