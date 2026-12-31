// Self-test of the absence-claim guard (docs/decisions/0230): SPELLING (every
// form planted with a present identifier goes red, with an absent one stays
// green), ANCHOR (the shapes the grammar declares unread stay silent while the
// identifier IS present, so silence is the anchor's and not the source's),
// SHAPE (the lists that scope each walk and the floors pinned by identity,
// every walk proven non-empty BEFORE any `deepEqual([], …)`), existence read
// from parser tokens (a comment is not a token, a string literal is, a base
// name is), the ledger's four ratchet directions, the grammar refusals, and
// the CLI's exit.
//
// Plantings run on a COPY of the scan set's SENTINELS — the one ADR, the
// conventions document, the three READMEs, the one docs page and the three
// source files the instrument's constants name, plus the one source file that
// carries the present identifier — under a mkdtemp parent this file owns, with
// every floor lowered through the instrument's `floors` seam. A test never
// edits the tree it runs in, a copy checks in well under a second, and the
// real walks are proven above their real floors once, on the real tree. The
// CLI red test alone copies the whole scan set, because the CLI reads the
// real floors.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const {
  BLANKED_TOKENS,
  CONVENTIONS_FILE,
  CONVENTIONS_FLOOR,
  DECISIONS_DIR,
  DECISIONS_FLOOR,
  DECISIONS_SENTINEL,
  DEFAULT_FLOORS,
  DOCS_CONTENT_DIR,
  DOCS_PAGE_FLOOR,
  DOCS_SENTINEL,
  IDENTIFIER_FORM,
  LEDGER_FILE,
  README_FLOOR,
  README_ROOTS,
  README_SENTINELS,
  README_SKIP,
  REFERENCE_KEY,
  SOURCE_EXTENSIONS,
  SOURCE_FLOOR,
  SOURCE_ROOTS,
  SOURCE_SENTINELS,
  SOURCE_SKIP_DIRS,
  SOURCE_SKIP_FILE,
  SOURCE_SKIP_PREFIXES,
  absenceClaims,
  checkAbsenceClaims,
  collectCarriers,
  collectDecisions,
  collectDocsPages,
  collectExistence,
  collectReadmes,
  collectSourceFiles,
  documentSentences,
  existenceOf,
  isIdentifierForm,
} = await import("./check-absence-claims.mjs");
const { sentenceDigest } = await import("./check-subject-rule.mjs");
const { UNREADABLE_SHAPES, parseSource } = await import("./js-source-view.mjs");

// --- fixture plumbing --------------------------------------------------------

/** Present in the source as a string literal (the MCP tool's registered name). */
const PRESENT = "propose_jobs";
const PRESENT_CARRIER = "packages/mcp/src/proposal-tools.ts";
/** Absent from the source files that the guard reads (ADR-0064 records its retirement). */
const ABSENT = "person_link";
/** Absent from the source AND claimed by no document, so a source plant turns red only on the test's own claim. */
const UNCLAIMED = "planted_ghost_name";
/** Where a plant goes by default: the ADR sentinel, appended after its last line. */
const PLANT_CARRIER = DECISIONS_SENTINEL;
/** The copy carries only sentinels, so every walk's floor is lowered to "non-empty". */
const FLOORS = { decisions: 0, conventions: 0, readmes: 0, docsPages: 0, source: 0 };

function emptySentinelLedger(full, root) {
  if (!full) {
    mkdirSync(dirname(join(root, LEDGER_FILE)), { recursive: true });
    writeJson(root, LEDGER_FILE, []);
  }
}

/**
 * The scan set's sentinels, copied — plus the file carrying `PRESENT` and an
 * empty ledger. `full` copies every document and source file the walks
 * enumerate and the real ledger instead (the CLI reads the real floors).
 */
function copyScanSet(t, { full = false } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "absence-claims-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "tree");
  const paths = full
    ? [
        DECISIONS_DIR,
        CONVENTIONS_FILE,
        ...collectReadmes(REPO_ROOT),
        DOCS_CONTENT_DIR,
        LEDGER_FILE,
        ...collectSourceFiles(REPO_ROOT),
      ]
    : [
        DECISIONS_SENTINEL,
        CONVENTIONS_FILE,
        ...README_SENTINELS,
        DOCS_SENTINEL,
        ...SOURCE_SENTINELS,
        PRESENT_CARRIER,
      ];
  for (const rel of paths) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(root, rel), { recursive: true });
  }
  // The real ledger's rows freeze sentences of ADRs the sentinel copy does not
  // carry, so they would read as dead there; the sentinel copy starts from an
  // empty ledger (the real rows are proven live on the real tree, AC5).
  emptySentinelLedger(full, root);
  return root;
}

function writeJson(root, rel, value) {
  writeFileSync(join(root, rel), `${JSON.stringify(value, null, 2)}\n`);
}

function appendText(root, rel, text) {
  writeFileSync(join(root, rel), `${readFileSync(join(root, rel), "utf8")}\n${text}\n`);
}

function writeSource(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** `{ key, sha256, line }` of the LAST sentence of `carrier` in the copy that contains `needle` — plants are appended. */
function plantedSentence(root, carrier, needle) {
  const sentence = documentSentences(readFileSync(join(root, carrier), "utf8"), carrier).findLast(
    (s) => s.text.includes(needle),
  );
  assert.ok(sentence, `${carrier} carries no sentence with ${needle}`);
  return { key: sentence.key, sha256: sentenceDigest(sentence.text), line: sentence.line };
}

const check = (root, options = {}) => checkAbsenceClaims(root, { floors: FLOORS, ...options });
const byRule = (violations, rule) => violations.filter((v) => v.rule === rule);
const messages = (violations) => violations.map((v) => `${v.file}:${v.line} ${v.message}`);

// --- SHAPE: the scan set is pinned by identity, and every walk is real -------

test("SHAPE: the lists that scope each walk, the floors, the grammar's shapes and the blanked tokens are pinned by identity", () => {
  assert.equal(CONVENTIONS_FILE, "docs/domain-conventions.md");
  assert.deepEqual(README_ROOTS, ["."]);
  assert.deepEqual(README_SKIP, [
    "node_modules",
    "dist",
    "build",
    ".turbo",
    ".react-router",
    "coverage",
    "graphify-out",
  ]);
  assert.deepEqual(SOURCE_ROOTS, ["apps", "packages"]);
  assert.deepEqual(SOURCE_EXTENSIONS, [".ts", ".tsx", ".mjs", ".cjs"]);
  assert.deepEqual(SOURCE_SKIP_DIRS, [
    "node_modules",
    "dist",
    "build",
    ".turbo",
    ".react-router",
    "coverage",
    "__snapshots__",
    "drizzle",
    "testing",
  ]);
  assert.deepEqual(SOURCE_SKIP_PREFIXES, ["apps/web-e2e/"]);
  assert.equal(SOURCE_SKIP_FILE.source, String.raw`\.(?:test|spec)\.`);
  assert.deepEqual(DEFAULT_FLOORS, {
    decisions: 200,
    conventions: 50_000,
    readmes: 35,
    docsPages: 30,
    source: 900,
  });
  assert.deepEqual(BLANKED_TOKENS, [
    "codeFenced",
    "codeIndented",
    "htmlFlow",
    "htmlText",
    "mdxjsEsm",
    "mdxFlowExpression",
    "mdxTextExpression",
    "mdxJsxFlowTag",
    "mdxJsxTextTag",
  ]);
  assert.equal(IDENTIFIER_FORM.source, String.raw`^[A-Za-z_$][\w$]*(?:[.:-][\w$]+)*$`);
  assert.equal(REFERENCE_KEY.source, String.raw`^[A-Z]{1,5}-\d+$`);
});

test("SHAPE: every walk over the real tree is above its floor with its sentinels, the reading finds claims, and only then is the tree green", () => {
  const { units, violations, census } = collectCarriers(REPO_ROOT);
  assert.deepEqual(violations, []);
  assert.ok(census.decisions > DECISIONS_FLOOR, `decisions ${census.decisions}`);
  assert.ok(census.conventions > CONVENTIONS_FLOOR, `conventions ${census.conventions}`);
  assert.ok(census.readmes > README_FLOOR, `readmes ${census.readmes}`);
  assert.ok(census.docsPages > DOCS_PAGE_FLOOR, `docs pages ${census.docsPages}`);
  for (const group of ["decisions", "conventions", "readme", "docs"]) {
    assert.ok(
      units.some((unit) => unit.group === group),
      `group ${group} produced no unit`,
    );
  }
  for (const carrier of [
    DECISIONS_SENTINEL,
    CONVENTIONS_FILE,
    ...README_SENTINELS,
    DOCS_SENTINEL,
  ]) {
    assert.ok(
      units.some((unit) => unit.carrier === carrier),
      `${carrier} produced no unit`,
    );
  }
  assert.ok(collectDecisions(REPO_ROOT).includes(DECISIONS_SENTINEL));
  assert.ok(collectDocsPages(REPO_ROOT).includes(DOCS_SENTINEL));
  const existence = collectExistence(REPO_ROOT);
  assert.deepEqual(existence.violations, []);
  assert.ok(existence.files.length > SOURCE_FLOOR, `source files ${existence.files.length}`);
  for (const sentinel of SOURCE_SENTINELS) assert.ok(existence.files.includes(sentinel), sentinel);
  assert.ok(existence.files.includes(PRESENT_CARRIER));
  assert.ok(collectSourceFiles(REPO_ROOT).every((file) => !SOURCE_SKIP_FILE.test(file)));
  // The fixture identifiers are what the plantings assume: one present as a
  // string, one absent in every reading.
  assert.deepEqual(existenceOf(existence, PRESENT), { file: PRESENT_CARRIER, kind: "string" });
  assert.equal(existenceOf(existence, ABSENT), null);
  // The reading is real on the tree: at least one anchored claim exists (all
  // of them true, or the verdict below would not be empty).
  const anchored = units.flatMap((unit) => absenceClaims(unit.text));
  assert.ok(anchored.length > 0, "no anchored claim in the real tree");
  // Only after the walks are proven real does the verdict count.
  assert.deepEqual(checkAbsenceClaims(REPO_ROOT), []);
});

test("SHAPE: a source file that vanishes between enumeration and read is a skip — no red, no basename left behind", (t) => {
  // The lane runs against a live tree: a sibling test's on-tree fixture can be
  // enumerated by the walk and gone by the read. `walkFiles` follows no
  // symlink, so the vanished entry is planted through the enumeration seam.
  const root = copyScanSet(t);
  const vanished = "packages/mcp/src/vanished-after-enumeration.ts";
  const existence = collectExistence(root, 0, [...collectSourceFiles(root), vanished]);
  assert.deepEqual(existence.violations, []);
  assert.ok(existence.files.includes(vanished), "the enumeration is returned as given");
  assert.equal(existence.basenames.has(basename(vanished)), false);
  assert.deepEqual(existenceOf(existence, PRESENT), { file: PRESENT_CARRIER, kind: "string" });
});

test("SHAPE: emptying any of the five walks is an absence-claims-scan-set red, not a quieter green", (t) => {
  const cases = [
    ["decisions", (root) => rmSync(join(root, DECISIONS_DIR), { recursive: true })],
    ["the decisions sentinel", (root) => rmSync(join(root, DECISIONS_SENTINEL))],
    ["the conventions file", (root) => rmSync(join(root, CONVENTIONS_FILE))],
    ["the conventions text", (root) => writeFileSync(join(root, CONVENTIONS_FILE), "")],
    [
      "every README",
      (root) => {
        for (const rel of collectReadmes(root)) rmSync(join(root, rel));
      },
    ],
    ["a README sentinel", (root) => rmSync(join(root, README_SENTINELS[1]))],
    ["docs pages", (root) => rmSync(join(root, DOCS_CONTENT_DIR), { recursive: true })],
    ["the docs sentinel", (root) => rmSync(join(root, DOCS_SENTINEL))],
    [
      "every source file",
      (root) => {
        for (const rel of collectSourceFiles(root)) rmSync(join(root, rel));
      },
    ],
    ["a source sentinel", (root) => rmSync(join(root, SOURCE_SENTINELS[0]))],
  ];
  for (const [label, empty] of cases) {
    const root = copyScanSet(t);
    empty(root);
    const violations = byRule(check(root), "absence-claims-scan-set");
    assert.ok(violations.length > 0, `${label}: no scan-set violation`);
  }
  // A walk under its floor is the same red — the copy carries one ADR against a floor of five.
  const floored = byRule(
    check(copyScanSet(t), { floors: { ...FLOORS, decisions: 5 } }),
    "absence-claims-scan-set",
  );
  assert.ok(
    floored.some((v) => /floor of 5\b/.test(v.message)),
    messages(floored),
  );
  // The copy itself is green before any plant, so every red below is the plant's.
  assert.deepEqual(check(copyScanSet(t)), []);
});

// --- SPELLING (AC1) ---------------------------------------------------------------

test("AC1: a present identifier claimed retired in an ADR is red with the source path and its kind; an absent one is green", (t) => {
  for (const [presentClaim, absentClaim] of [
    [`\`${PRESENT}\` is retired.`, `\`${ABSENT}\` is retired.`],
    [`\`${PRESENT}\` は退役した。`, `\`${ABSENT}\` は退役した。`],
  ]) {
    const red = copyScanSet(t);
    appendText(red, PLANT_CARRIER, presentClaim);
    const violations = check(red);
    assert.equal(violations.length, 1, messages(violations));
    assert.equal(violations[0].rule, "absence-claim");
    assert.equal(violations[0].file, PLANT_CARRIER);
    const { line, sha256 } = plantedSentence(red, PLANT_CARRIER, PRESENT);
    assert.equal(violations[0].line, line);
    assert.ok(
      violations[0].message.includes(`identifier ${PRESENT} is in ${PRESENT_CARRIER} (string)`),
    );
    // The message hands over what a ledger row would need.
    assert.ok(violations[0].message.includes(`identifier=${PRESENT}, sha256=${sha256}`));
    const green = copyScanSet(t);
    appendText(green, PLANT_CARRIER, absentClaim);
    assert.deepEqual(check(green), []);
  }
});

test("AC1: every one of the six forms planted with the present identifier is red — six sentences, six reds", (t) => {
  const root = copyScanSet(t);
  const plants = [
    `\`${PRESENT}\` is now retired.`,
    `\`${PRESENT}\` does not exist.`,
    `We removed the \`${PRESENT}\`.`,
    `\`${PRESENT}\` はもう無い。`,
    `\`${PRESENT}\` を廃止した。`,
    `\`${PRESENT}\` 已移除。`,
  ];
  appendText(root, PLANT_CARRIER, plants.join("\n\n"));
  const violations = check(root);
  assert.equal(violations.length, plants.length, messages(violations));
  assert.ok(violations.every((v) => v.rule === "absence-claim" && v.file === PLANT_CARRIER));
});

function assertMarkupBetweenSpanAndPredicate(forms) {
  assert.deepEqual(forms("the level `open_to_info` (情報収集中) is retired"), ["F1:open_to_info"]);
  assert.deepEqual(forms("`propose_jobs`（旧値）は退役"), ["F4:propose_jobs"]);
  assert.deepEqual(forms("**`propose_jobs`** is retired"), ["F1:propose_jobs"]);
  assert.deepEqual(forms("[`propose_jobs`](../x.md) is retired"), ["F1:propose_jobs"]);
  assert.deepEqual(forms("removed **`propose_jobs`**"), ["F3:propose_jobs"]);
}

test("the grammar: each form fires directly on the code span, and the identifier is taken as written", () => {
  const forms = (sentence) => absenceClaims(sentence).map((c) => `${c.form}:${c.identifier}`);
  assert.deepEqual(forms("`propose_jobs` is retired"), ["F1:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs` were already dropped"), ["F1:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs` does not exist"), ["F2:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs` no longer exists"), ["F2:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs` is no longer exported"), ["F2:propose_jobs"]);
  assert.deepEqual(forms("Removed `propose_jobs`"), ["F3:propose_jobs"]);
  assert.deepEqual(forms("we retired the `propose_jobs`, and moved on"), ["F3:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs` は退役"), ["F4:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs`が既に存在しない"), ["F4:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs` を削除した"), ["F5:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs` 已经删除"), ["F6:propose_jobs"]);
  assert.deepEqual(forms("`propose_jobs`不存在"), ["F6:propose_jobs"]);
  // Two spans, two claims; whitespace inside the sentence is collapsed first.
  assert.deepEqual(forms("`propose_jobs` is\n  retired and `person_link` is gone"), [
    "F1:propose_jobs",
    "F1:person_link",
  ]);
  // A file is named by its base name, dot included.
  assert.deepEqual(forms("`judge-job-fit.ts` is retired"), ["F1:judge-job-fit.ts"]);
  // One parenthetical gloss, emphasis and link markup sit between the span and
  // its predicate without changing what the predicate is about (ADR-0084's
  // `open_to_info` and `ready_to_move` were once silent under "directly").
  assertMarkupBetweenSpanAndPredicate(forms);
  // A negated Japanese verb denies the retirement; a place before the span makes it local.
  assert.deepEqual(forms("`propose_jobs` は退役していない"), []);
  assert.deepEqual(forms("`propose_jobs` を削除しておらず"), []);
  assert.deepEqual(forms("`users` には `updated_at` が無い"), []);
  assert.deepEqual(forms("`users` に `updated_at` は存在しない"), []);
  // The place is a code span with に/には; an adverb ending in に is not one.
  assert.deepEqual(forms("既に `propose_jobs` は無い"), ["F4:propose_jobs"]);
  assert.deepEqual(forms("同時に `propose_jobs` は退役"), ["F4:propose_jobs"]);
});

test("R2: a hand-wrapped sentence whose code span lands at a line's head is one sentence, so the words before the span still govern it", () => {
  // `splitSentences` reads a line opening with a backtick as a block opener; the
  // masked view hides the span's backticks so the cut does not fire there
  // (960 such lines were in the tree: "arm of" was cut away from its span
  // and read as a false red, and "removed" was cut away and missed).
  const wrapped = documentSentences(
    "the employer arm of\n`propose_jobs` is gone.\n\nWe removed\n`propose_jobs`.\n",
    "w.md",
  );
  assert.deepEqual(
    wrapped.map((s) => [s.line, s.text, absenceClaims(s.text).map((c) => c.form)]),
    [
      [1, "the employer arm of\n`propose_jobs` is gone", []],
      [4, "We removed\n`propose_jobs`", ["F3"]],
    ],
  );
  // A fence's backticks are not a span's: the fence still opens a block and is blanked.
  const fenced = documentSentences("prose\n```\n`propose_jobs` is retired.\n```\n", "f.md");
  assert.deepEqual(
    fenced.map((s) => s.text),
    ["prose"],
  );
});

// --- ANCHOR (AC2) ------------------------------------------------------------------

test("AC2: ANCHOR — the unread shapes planted with the PRESENT identifier leave the copy green", (t) => {
  const root = copyScanSet(t);
  const silent = [
    `There is no \`${PRESENT}\` column on that table.`,
    `no \`${PRESENT}\` here.`,
    `\`${PRESENT}\` を持たない表。`,
    `\`${PRESENT}\` が付かない。`,
    `- **\`${PRESENT}\`** — rejected.`,
    `\`${PRESENT}\` — 却下。`,
    `\`\`\`\n\`${PRESENT}\` is retired.\n\`\`\``,
    `    \`${PRESENT}\` is retired.`,
    `the employer arm of \`${PRESENT}\` is gone.`,
    `the wiring on \`${PRESENT}\` was removed.`,
    `\`${PRESENT}\` is gone from every input.`,
    `\`${PRESENT}\` was removed in a later release.`,
    `a since-retired \`${PRESENT}\` field.`,
    `removed the \`${PRESENT}\` wiring.`,
    `\`${PRESENT}\` の腕を退役した。`,
    `\`${PRESENT}\` は削除できないままにする。`,
    `\`${PRESENT}\` は退役していない。`,
    `\`users\` には \`${PRESENT}\` が無い。`,
    `\`relation "${PRESENT}" does not exist\` is the error.`,
    `<!-- \`${PRESENT}\` is retired. -->`,
    `<details>\n\`${PRESENT}\` is retired.\n</details>`,
    `\`${PRESENT}\` is not removed.`,
  ];
  appendText(root, PLANT_CARRIER, silent.join("\n\n"));
  assert.deepEqual(check(root), []);
  // The grammar's own account of each: no claim at all, not a claim judged absent.
  for (const sentence of silent) {
    // Code blocks and HTML are the prose view's silence, not the grammar's.
    const isSilencedByProseView =
      sentence.startsWith("```") || sentence.startsWith("    ") || sentence.startsWith("<");
    if (isSilencedByProseView) {
      continue;
    }
    assert.deepEqual(absenceClaims(sentence), [], sentence);
  }
});

test("AC2: a code span that is not an identifier in shape is not read", () => {
  for (const text of ["KEY-123", "ADR-0226", "D-060", "a/b.ts", "name", "terms", "Foo", "x"]) {
    assert.equal(isIdentifierForm(text), false, text);
  }
  for (const text of [
    "propose_jobs",
    "judge-job-fit.ts",
    "hasAssessableProfileMaterial",
    "ns:tool",
    "basics.email",
    "longword1",
    "#private",
  ]) {
    assert.equal(isIdentifierForm(text), text !== "#private", text);
  }
  assert.deepEqual(absenceClaims("`KEY-123` is retired and `a/b.ts` is gone"), []);
  assert.deepEqual(absenceClaims("`name` is gone"), []);
});

test("AC2: in an .mdx page an ESM export, an expression and a JSX tag are blanked while its prose is read", (t) => {
  const silent = copyScanSet(t);
  appendText(
    silent,
    DOCS_SENTINEL,
    [
      `export const planted = "\`${PRESENT}\` is retired.";`,
      `{"\`${PRESENT}\` is retired."}`,
      `<Callout title="\`${PRESENT}\` is retired." />`,
    ].join("\n\n"),
  );
  assert.deepEqual(check(silent), []);
  const red = copyScanSet(t);
  appendText(red, DOCS_SENTINEL, `<Callout>\`${PRESENT}\` is retired.</Callout>`);
  const violations = check(red);
  assert.equal(violations.length, 1, messages(violations));
  assert.equal(violations[0].file, DOCS_SENTINEL);
});

function assertBomAddedBack() {
  const bom = documentSentences("\uFEFF`propose_jobs` is retired.\n\n`a` b.", "z.md");
  assert.equal(bom[0].text, "`propose_jobs` is retired");
  assert.deepEqual(absenceClaims(bom[0].text), [{ identifier: "propose_jobs", form: "F1" }]);
}

test("R2: a code span keeps its dot inside one sentence, and a blanked fence keeps the line numbers", () => {
  const sentences = documentSentences("`judge-job-fit.ts` is retired. Next one.", "x.md");
  assert.deepEqual(
    sentences.map((s) => s.text),
    ["`judge-job-fit.ts` is retired", "Next one"],
  );
  const text = "# H\n\n```\n`propose_jobs` is retired.\n```\n\n`propose_jobs` is retired.\n";
  const claims = documentSentences(text, "y.md").filter((s) => absenceClaims(s.text).length > 0);
  assert.deepEqual(
    claims.map((s) => [s.line, s.text]),
    [[7, "`propose_jobs` is retired"]],
  );
  // A BOM is kept out of the grammar and added back to every offset.
  assertBomAddedBack();
});

// --- existence is read from tokens (AC3) --------------------------------------------

test("AC3: existence is read from tokens — a comment is green, a string literal is red, a base name is red, an identifier is red", (t) => {
  const plant = `\`${UNCLAIMED}\` is retired.`;
  const cases = [
    ["a comment", `// ${UNCLAIMED} lives here only in a comment\nexport const x = 1;\n`, null],
    ["a regular expression", `export const r = /${UNCLAIMED}/;\n`, null],
    ["a template with a substitution", `export const t = \`${UNCLAIMED}\${1}\`;\n`, null],
    ["a string literal", `export const s = "${UNCLAIMED}";\n`, "string"],
    ["a template without substitution", `export const s = \`${UNCLAIMED}\`;\n`, "string"],
    ["an identifier", `export const ${UNCLAIMED} = 1;\n`, "identifier"],
    ["a private identifier", `export class A { #${UNCLAIMED} = 1; }\n`, "identifier"],
  ];
  for (const [label, source, kind] of cases) {
    const root = copyScanSet(t);
    writeSource(root, "packages/mcp/src/planted.ts", source);
    appendText(root, PLANT_CARRIER, plant);
    const violations = check(root);
    if (kind === null) {
      assert.deepEqual(violations, [], label);
    } else {
      assert.equal(violations.length, 1, `${label}: ${messages(violations)}`);
      assert.ok(
        violations[0].message.includes(` is in packages/mcp/src/planted.ts (${kind})`),
        `${label}: ${violations[0].message}`,
      );
    }
  }
  const named = copyScanSet(t);
  writeSource(named, `packages/mcp/src/${UNCLAIMED}.ts`, "export const x = 1;\n");
  appendText(named, PLANT_CARRIER, `\`${UNCLAIMED}.ts\` is retired.`);
  const violations = check(named);
  assert.equal(violations.length, 1, messages(violations));
  assert.ok(violations[0].message.includes(`is in packages/mcp/src/${UNCLAIMED}.ts (file name)`));
});

test("AC3: the declared limits of the existence set — tests, testing/, e2e, migrations, .sql and package.json scripts are not evidence", (t) => {
  const plant = `\`${UNCLAIMED}\` is retired.`;
  const outside = [
    ["a test file", "packages/mcp/src/planted.test.ts", `export const s = "${UNCLAIMED}";\n`],
    ["a spec file", "packages/mcp/src/planted.spec.tsx", `export const s = "${UNCLAIMED}";\n`],
    [
      "a testing/ helper",
      "packages/mcp/src/testing/planted.ts",
      `export const s = "${UNCLAIMED}";\n`,
    ],
    ["an e2e helper", "apps/web-e2e/tests/planted.ts", `export const s = "${UNCLAIMED}";\n`],
    ["a migration", "packages/db/drizzle/0001_planted.ts", `export const s = "${UNCLAIMED}";\n`],
    ["a .sql file", "packages/db/paradedb/planted.sql", `SELECT '${UNCLAIMED}';\n`],
    ["a package.json script", "package.json", `{"scripts":{"${UNCLAIMED}":"node x"}}\n`],
  ];
  for (const [label, rel, source] of outside) {
    const root = copyScanSet(t);
    writeSource(root, rel, source);
    appendText(root, PLANT_CARRIER, plant);
    assert.deepEqual(check(root), [], label);
  }
});

// --- the ledger's four directions (AC5) -----------------------------------------------

test("AC5-2: a live row naming the part turns the red green; a row whose sha256 drifted is red, not silently re-bound", (t) => {
  const root = copyScanSet(t);
  appendText(root, PLANT_CARRIER, `\`${PRESENT}\` is retired.`);
  const { key, sha256 } = plantedSentence(root, PLANT_CARRIER, PRESENT);
  const row = {
    carrier: PLANT_CARRIER,
    key,
    identifier: PRESENT,
    sha256,
    part: "planted part",
    reason: "planted",
  };
  writeJson(root, LEDGER_FILE, [row]);
  assert.deepEqual(check(root), []);
  writeJson(root, LEDGER_FILE, [{ ...row, sha256: "0".repeat(64) }]);
  const violations = check(root);
  assert.equal(violations.length, 1, messages(violations));
  assert.equal(violations[0].rule, "absence-claims-ledger");
  assert.match(violations[0].message, /sha256 differs from the current sentence/);
  assert.equal(violations.filter((v) => /dead row/.test(v.message)).length, 0);
});

test("AC5-3: a row whose sentence stopped claiming, whose carrier vanished, or whose identifier left the source is a dead row", (t) => {
  const dead = (root, row) => {
    writeJson(root, LEDGER_FILE, [row]);
    const violations = byRule(check(root), "absence-claims-ledger");
    assert.ok(
      violations.some((v) => new RegExp(`dead row: ${row.carrier}:${row.key}`).test(v.message)),
      messages(violations),
    );
  };
  const base = {
    identifier: PRESENT,
    sha256: "0".repeat(64),
    part: "planted part",
    reason: "planted",
  };
  dead(copyScanSet(t), { ...base, carrier: PLANT_CARRIER, key: "1" });
  dead(copyScanSet(t), { ...base, carrier: "docs/decisions/9999-vanished.md", key: "1" });
  // The sentence became true: the identifier is absent, so the row has nothing to freeze.
  const truthful = copyScanSet(t);
  appendText(truthful, PLANT_CARRIER, `\`${ABSENT}\` is retired.`);
  const { key, sha256 } = plantedSentence(truthful, PLANT_CARRIER, ABSENT);
  dead(truthful, {
    carrier: PLANT_CARRIER,
    key,
    identifier: ABSENT,
    sha256,
    part: "p",
    reason: "r",
  });
});

test("AC5-4: a row with an empty part, a part equal to the identifier, an empty reason, or no ledger file at all is red", (t) => {
  const root = copyScanSet(t);
  appendText(root, PLANT_CARRIER, `\`${PRESENT}\` is retired.`);
  const { key, sha256 } = plantedSentence(root, PLANT_CARRIER, PRESENT);
  const row = { carrier: PLANT_CARRIER, key, identifier: PRESENT, sha256, part: "p", reason: "r" };
  for (const [patch, expected] of [
    [{ part: "" }, /part is empty/],
    [{ part: ` ${PRESENT} ` }, /part is the identifier propose_jobs itself/],
    [{ reason: "  " }, /reason is empty/],
  ]) {
    writeJson(root, LEDGER_FILE, [{ ...row, ...patch }]);
    const violations = byRule(check(root), "absence-claims-ledger");
    assert.ok(
      violations.some((v) => expected.test(v.message)),
      `${JSON.stringify(patch)}: ${messages(violations)}`,
    );
  }
  writeJson(root, LEDGER_FILE, [row, row]);
  assert.ok(byRule(check(root), "absence-claims-ledger").some((v) => /duplicate/.test(v.message)));
  rmSync(join(root, LEDGER_FILE));
  assert.ok(
    byRule(check(root), "absence-claims-ledger").some((v) =>
      /the ledger file is missing/.test(v.message),
    ),
  );
});

// --- refusals (AC6) ---------------------------------------------------------------------

test("AC6: a source file the parser refuses and an .mdx page MDX refuses are absence-claims-unreadable reds, never skips", (t) => {
  const source = copyScanSet(t);
  writeSource(source, "packages/mcp/src/broken.ts", "export const = ;\n");
  const sourceViolations = check(source);
  assert.equal(sourceViolations.length, 1, messages(sourceViolations));
  assert.equal(sourceViolations[0].rule, "absence-claims-unreadable");
  assert.equal(sourceViolations[0].file, "packages/mcp/src/broken.ts");
  assert.ok(
    sourceViolations[0].message.includes(UNREADABLE_SHAPES[1]),
    sourceViolations[0].message,
  );

  const page = copyScanSet(t);
  writeSource(page, `${DOCS_CONTENT_DIR}/docs/en/broken.mdx`, "import x from\n\nprose\n");
  const pageViolations = check(page);
  assert.equal(pageViolations.length, 1, messages(pageViolations));
  assert.equal(pageViolations[0].rule, "absence-claims-unreadable");
  assert.equal(pageViolations[0].file, `${DOCS_CONTENT_DIR}/docs/en/broken.mdx`);
  // acorn reports where the ESM chunk it could not parse ended: the blank line.
  assert.equal(pageViolations[0].line, 3);
});

function assertReadableSourceRead(t) {
  const readable = copyScanSet(t);
  writeSource(readable, "packages/mcp/src/fixture.ts", "export const a = 1;\n");
  assert.deepEqual(collectExistence(readable, 0).violations, []);
}

test("ADR-0197: every row of the SHARED refusal ledger is a refusal this lane reports or witnesses", (t) => {
  // Every instrument reading source through `js-source-view.mjs` shares one
  // refusal ledger, pinned by identity once in that module's own suite, and
  // this file witnesses each row: row 2 through the lane's own walk (a refusal becomes an
  // `absence-claims-unreadable` violation, never a skip), the other three
  // through the shared reader directly, because this lane's walk cannot reach
  // them — its extensions are all mapped (row 1), nothing outside a test may
  // hand the reader a parser (row 3), and the existence set carries no `.mdx`
  // (row 4; the docs pages go through the instrument's own micromark, not the
  // shared reader). A row this lane cannot turn red is a row the other lanes
  // hold alone, which is the drift the union forbids.
  const refusalOf = (witness) => {
    try {
      witness();
    } catch (error) {
      return error.message;
    }
    return null;
  };
  const broken = copyScanSet(t);
  writeSource(broken, "packages/mcp/src/broken.ts", "export const = ;\n");
  const witnesses = [
    () => parseSource("const a = 1;\n", "packages/mcp/src/fixture.txt"),
    () => {
      const [violation] = collectExistence(broken, 0).violations;
      throw new Error(violation?.message ?? "no violation");
    },
    () => parseSource("const a = 1;\n", "packages/mcp/src/fixture.ts", { parse: () => ({}) }),
    // Text MDX refuses and JavaScript accepts, so the syntax-error row cannot absorb it.
    () => parseSource("{ const a = 1; }\n", "packages/mcp/src/fixture.mdx"),
  ];
  assert.equal(witnesses.length, UNREADABLE_SHAPES.length);
  for (const [index, witness] of witnesses.entries()) {
    const message = refusalOf(witness);
    assert.ok(message !== null, `row ${index + 1}: no refusal`);
    assert.ok(message.includes(UNREADABLE_SHAPES[index]), `row ${index + 1}: ${message}`);
  }
  // Not vacuous: a source this lane CAN read comes back read.
  assertReadableSourceRead(t);
});

// --- CLI (AC7) ---------------------------------------------------------------------------

test("AC7: the CLI exits 1 with the failing line when a copy carries a planted claim", (t) => {
  // The CLI resolves its root from its own location and reads the real floors,
  // so this one copy carries the whole scan set; the instrument and the modules
  // it imports live beside it, and node_modules is a symlink so the parsers
  // resolve from the copy exactly as they do from the tree.
  const root = copyScanSet(t, { full: true });
  for (const file of [
    "check-absence-claims.mjs",
    "check-subject-rule.mjs",
    "check-i18n-catalogs.mjs",
    "sweep-fs.mjs",
    "js-source-view.mjs",
  ]) {
    cpSync(join(REPO_ROOT, "scripts", file), join(root, "scripts", file));
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  appendText(root, PLANT_CARRIER, `\`${PRESENT}\` is retired.`);
  const { line } = plantedSentence(root, PLANT_CARRIER, PRESENT);
  const run = spawnSync(process.execPath, [join(root, "scripts/check-absence-claims.mjs")], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
  assert.ok(run.stderr.includes(`${PLANT_CARRIER}:${line} [absence-claim] `), run.stderr);
  assert.match(run.stderr, /1 violation\(s\)/);
});
