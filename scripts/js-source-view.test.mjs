// The shared JS source view's own guard: that the view preserves every offset
// it hands back, that the shapes it refuses are refused, that it IS shared,
// and that it is not a test (ADR-0197).
//
// What no instrument can see from inside is that each of them imports this
// module, and that the module stayed importable by a non-test. Those are what
// this file watches, alongside the reading itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { trackedFiles } from "./control-byte-scan.mjs";
import {
  READABLE_EXTENSIONS,
  SPECIFIER_ARMS,
  UNREADABLE_SHAPES,
  UnreadableSourceError,
  commentView,
  neutralizeNonCode,
  parseDiagnosticsOf,
  parseSource,
  scriptKindFor,
  specifierPositions,
} from "./js-source-view.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const MODULE = "scripts/js-source-view.mjs";
const SELF = "scripts/js-source-view.test.mjs";
const JS_FAMILY_RE = /\.(?:[cm]?ts|[cm]?js)x?$/;

/** Every tracked JS-family path. */
const trackedSources = () => trackedFiles().filter((path) => JS_FAMILY_RE.test(path));

/** A ledger row read as a literal, so a pin matches its exact words. */
const escapeForRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// --- the contract the callers hold ------------------------------------------

test("the view preserves byte length and line count over the whole tracked tree", () => {
  // The callers hold OFFSETS into the original text — a zod literal's index, a
  // module specifier's index — and compare them against this view character by
  // character. A view one byte short is a view answering about the wrong line
  // for everything after it, which no assertion downstream could attribute.
  const paths = trackedSources();
  assert.ok(paths.length > 2000, `only ${paths.length} sources enumerated`);
  const seenExtensions = new Set();
  const seenKinds = new Set();
  let bytesRead = 0;
  for (const path of paths) {
    const text = readFileSync(join(REPO_ROOT, path), "utf8");
    seenExtensions.add(JS_FAMILY_RE.exec(path)[0]);
    seenKinds.add(scriptKindFor(path));
    bytesRead += text.length;
    let view;
    let kept;
    try {
      view = neutralizeNonCode(text, { path });
      kept = commentView(text, { path });
    } catch (error) {
      throw new Error(`${path} was refused: ${error.message}`);
    }
    assert.equal(view.length, text.length, `${path}: length moved`);
    assert.equal(kept.length, text.length, `${path}: length moved (comment view)`);
    assert.equal(view.split("\n").length, text.split("\n").length, `${path}: lines moved`);
    assert.equal(
      kept.split("\n").length,
      text.split("\n").length,
      `${path}: lines moved (comment view)`,
    );
  }
  // Checked in the WIDENING direction only, the same stance the sweep takes: an
  // extension present in the tree that this view cannot place would otherwise
  // be read by nobody. Pinning the observed set by identity instead would go
  // red on the day somebody adds the tree's first `.cjs`, which is not a defect.
  assert.deepEqual(
    [...seenExtensions].filter((extension) => !READABLE_EXTENSIONS.includes(extension)).sort(),
    [],
  );
  // Anti-vacuity, and the part that matters: a property check that exercised
  // only ONE language variant would say nothing about the other two, and the
  // ScriptKind is exactly what a defaulted path would have got wrong.
  assert.deepEqual(
    [...seenKinds].sort(),
    [ts.ScriptKind.JS, ts.ScriptKind.TS, ts.ScriptKind.TSX].sort(),
  );
  assert.ok(bytesRead > 1_000_000, `the walk read only ${bytesRead} bytes`);
});

test("a surrogate pair survives blanking as two units, so offsets after it hold", () => {
  // A UTF-16 code unit is the unit the callers count in, and an astral
  // character is two of them. A blanker that walked code POINTS would hand back
  // a shorter string and silently move every offset past the first emoji.
  const text = 'const a = "𝒳🙂";\nconst b = z.string();\n';
  const view = neutralizeNonCode(text, { path: "fixture.ts" });
  assert.equal(view.length, text.length);
  assert.equal(view, 'const a = "    ";\nconst b = z.string();\n');
  assert.equal(view.indexOf("z.string()"), text.indexOf("z.string()"));
});

test("comments, strings, templates and regex literals are blanked, delimiters kept", () => {
  const text = [
    'const s = "abc";',
    "const t = `a${b}c`;",
    "const r = /ab'c/gi;",
    "// note",
    "/* block */",
    "const n = 1;",
  ].join("\n");
  assert.equal(
    neutralizeNonCode(text, { path: "fixture.ts" }),
    [
      'const s = "   ";',
      "const t = `      `;",
      // A regex keeps only its OPENING delimiter: the closing `/` is followed
      // by flags, and a surviving flag letter would put an identifier into the
      // code view that the source does not contain.
      "const r = /       ;",
      "       ",
      "           ",
      "const n = 1;",
    ].join("\n"),
  );
  // And the mirror image, which is the view an escape marker is matched
  // against: the comments verbatim and NOTHING else — the code is gone too, not
  // only the literals, so no character outside a comment can spoof one.
  assert.equal(
    commentView(text, { path: "fixture.ts" }),
    [
      "                ",
      "                   ",
      "                   ",
      "// note",
      "/* block */",
      "            ",
    ].join("\n"),
  );
});

function assertMdxNonVacuity(MARKER) {
  const esm = `import a from "./m.mjs";\n${MARKER}\n`;
  assert.match(commentView(esm, { path: "fixture.mdx" }), /forged/);
  assert.ok(neutralizeNonCode(esm, { path: "fixture.mdx" }).includes("import a from"));
  assert.doesNotMatch(
    commentView(`${MARKER}\nimport a from "./m.mjs";\n`, { path: "fixture.mdx" }),
    /forged/,
    "a marker ABOVE an import is prose in MDX, not a comment",
  );
  for (const [shape, text] of [
    ["shebang", `#!/usr/bin/env node ${MARKER}\n`],
    ["jsx text", `<p>${MARKER}</p>\n`],
    ["prose", `A sentence, and then ${MARKER}\n`],
  ]) {
    assert.doesNotMatch(commentView(text, { path: "fixture.mdx" }), /forged/, `mdx ${shape}`);
    assert.doesNotMatch(neutralizeNonCode(text, { path: "fixture.mdx" }), /forged/, `mdx ${shape}`);
  }
}

test("the comment view keeps only comments, in every language variant it can read", () => {
  // What the mixed view could not say. Copying the comments INTO the code view
  // carried the verbatim regions along with them, and a `//` written as jsx
  // prose or inside a shebang then read to a line-oriented matcher exactly as a
  // real comment does — every escape MATCHED AGAINST THIS READER forgeable out
  // of text the author does not own (measured on `unbounded-string`). Other
  // markers in the repo — `clock-free:`, `copy-free:` and `empty-action-none:`
  // among them — read raw lines instead and were never in reach of this defect,
  // nor of this repair.
  //
  // Per EXTENSION, not per fixture: `ScriptKind.JS` carries the JSX variant, so
  // `.js`, `.mjs` and `.cjs` read jsx text too, and a `.tsx`-only fixture leaves
  // four of the five jsx-capable extensions unmeasured.
  const MARKER = "// unbounded-string: forged";
  const JSX_CAPABLE = new Set([".tsx", ".jsx", ".js", ".mjs", ".cjs"]);
  // `.mdx` reaches neither arm below, and the reason is the repair rather than
  // an exemption: a shebang and a jsx element are both MDX PROSE, so MDX's own
  // grammar puts neither into an `mdxjsEsm` chunk and both are blank before any
  // view is rendered. Forging a marker out of them is not narrowed here, it is
  // structurally gone — which the arm below measures rather than assumes.
  const FOREIGN_GRAMMAR = new Set([".mdx"]);
  for (const extension of READABLE_EXTENSIONS) {
    if (FOREIGN_GRAMMAR.has(extension)) continue;
    const path = `fixture${extension}`;
    const shebang = `#!/usr/bin/env node ${MARKER}\nconst a = 1;\n`;
    assert.doesNotMatch(commentView(shebang, { path }), /forged/, `${extension}: shebang`);
    // And the code view does NOT move: the shebang stays verbatim there, which
    // is the over-reporting side. Two pins in this file hold the verbatim copy —
    // `JSX text is copied verbatim` and `a shebang is copied verbatim` — so what
    // this line adds is per-extension reach, not the only witness.
    assert.ok(neutralizeNonCode(shebang, { path }).includes(MARKER), `${extension}: code view`);
    const jsx = `const v = <p>${MARKER}</p>;\nconst a = 1;\n`;
    if (!JSX_CAPABLE.has(extension)) {
      // The other three are `ScriptKind.TS`, where `<p>` is a type assertion
      // and the parser refuses the file outright. Asserted rather than skipped:
      // that refusal is why jsx forgery was never reachable there, and a
      // ScriptKind table that quietly started reading `.ts` as TSX would move it.
      assert.throws(() => commentView(jsx, { path }), UnreadableSourceError, extension);
      continue;
    }
    assert.doesNotMatch(commentView(jsx, { path }), /forged/, `${extension}: jsx text`);
    assert.ok(neutralizeNonCode(jsx, { path }).includes(MARKER), `${extension}: code view`);
  }
  // Non-vacuity, and it is the whole green above: the SAME marker in a real
  // comment survives in every extension, so what the arms measure is where the
  // text sits and not the marker being unreachable.
  for (const extension of READABLE_EXTENSIONS) {
    if (FOREIGN_GRAMMAR.has(extension)) continue;
    const view = commentView(`${MARKER}\nconst a = 1;\n`, { path: `fixture${extension}` });
    assert.match(view, /forged/, extension);
  }
  // And `.mdx`, whose non-vacuity has to be written differently because the
  // marker has to sit inside an ESM chunk to be a comment at all. Both
  // directions, so "the comment view came back empty" is not how this passes:
  // a comment INSIDE the ESM survives, and the same words as MDX prose — as a
  // shebang line, as jsx text, and as a bare sentence — reach neither view.
  // The marker goes AFTER the import, and that is MDX's rule rather than a
  // convenience: an ESM block starts at an `import` or `export` at the head of
  // a line, so the same marker written ABOVE one is a paragraph, the import
  // below it is that paragraph's second line, and the whole thing is prose.
  // Both directions are asserted, because the second is what a reader would
  // otherwise assume is a comment.
  assertMdxNonVacuity(MARKER);
});

test("a quote inside a regex literal no longer blinds anything after it", () => {
  // The class this module exists to close. The hand-written reader had no
  // notion of a regex literal, so one quote inside one opened a pseudo-string
  // and blanked every line below — measured hiding a live body-parser seat in
  // all four shapes below, and measured flipping `packages/harness/src/watch-pr.test.mjs`
  // into a sweep it has no business being in.
  const blinded = {
    "apostrophe in a character class": "const NAME_RE = /^[A-Za-z' -]+$/;",
    "apostrophe in a word": "const RE = /it's/;",
    "double quote": 'const RE = /["]/;',
    backtick: "const RE = /`/;",
  };
  for (const [label, prefix] of Object.entries(blinded)) {
    const text = `${prefix}\nimport parser from "a-module";\nparser.json();\n`;
    const view = neutralizeNonCode(text, { path: "fixture.ts" });
    assert.equal(view.length, text.length, label);
    // The code BELOW the literal is still code. This is the whole repair.
    assert.ok(view.includes('import parser from "'), `${label}: the specifier was blanked`);
    assert.ok(view.includes("parser.json();"), `${label}: the call was blanked`);
    // And the literal's own contents are gone, so a quote in it cannot be read
    // as opening anything.
    const literal = view.slice(prefix.indexOf("/"), prefix.length - 1);
    assert.match(literal, /^\/ *$/, `${label}: the literal survived as ${JSON.stringify(literal)}`);
  }
  // Division is not a regex, and the parser is what tells them apart — the one
  // decision no lexer makes reliably on its own.
  const division = "const q = a / b;\nconst s = 'x';\n";
  assert.equal(
    neutralizeNonCode(division, { path: "fixture.ts" }),
    "const q = a / b;\nconst s = ' ';\n",
  );
});

test("JSX text is copied verbatim, so a `/*` in prose opens no comment", () => {
  const text = "const v = <p>2/3 of it /* not a comment */ ok</p>;\nconst s = 'x';\n";
  const view = neutralizeNonCode(text, { path: "fixture.tsx" });
  assert.ok(view.includes("/* not a comment */"), view);
  assert.equal(view.length, text.length);
  // The unclosed spelling is the one that measures anything: with a `*/` on the
  // same line, a reader that DID open a comment there closes it again before
  // reaching any code, and the arm above is green either way.
  const unclosed = "const v = <p>2/3 /* ok</p>;\nconst n = 1;\n/** doc */\n";
  assert.ok(
    neutralizeNonCode(unclosed, { path: "fixture.tsx" }).includes("const n = 1;"),
    "JSX prose opened a comment that swallowed the code below it",
  );
});

test("every node kind that carries raw template text is hidden, types included", () => {
  // A template literal TYPE holds its text in `TemplateHead`/`Middle`/`Tail`,
  // which are neither string literals nor a `TemplateExpression`. Missing them
  // put a `/*` into code position and blanked the rest of the file — measured
  // hiding an unbounded boundary `z.string()` from `strings:check` and a live
  // unlimited `express.json()` from the body-parser sweep, both biome-clean and
  // both with zero parse errors.
  const typed = "type G = `${string}/*`;\nexport const S = z.string();\n";
  const view = neutralizeNonCode(typed, { path: "fixture.ts" });
  assert.equal(view.length, typed.length);
  assert.ok(view.includes("export const S = z.string();"), view);
  assert.match(view, /type G = `\s+`;/, view);
  // Both value-position siblings, so all three stay covered together. The
  // SUBSTITUTION-FREE spelling is its own arm: with only the interpolated one
  // pinned, narrowing `isStringLiteralLike` to `isStringLiteral` dropped
  // `NoSubstitutionTemplateLiteral` from the walk with all three lanes green.
  for (const valued of [
    "const g = `${x}/*`;\nexport const S = z.string();\n",
    "const g = `/*`;\nexport const S = z.string();\n",
  ]) {
    assert.ok(
      neutralizeNonCode(valued, { path: "fixture.ts" }).includes("export const S = z.string();"),
      valued,
    );
  }
  // A `/*` in ordinary code really does open a comment — otherwise the two arms
  // above would pass over a view that never opens one at all.
  assert.doesNotMatch(
    neutralizeNonCode("const a = 1; /* x */\nexport const S = z.string();\n", {
      path: "fixture.ts",
    }),
    /\/\* x \*\//,
  );
});

test("a shebang is copied verbatim, so a `/*` in one opens no comment", () => {
  // A shebang is TRIVIA, so no walk of the syntax tree reaches it. Measured on
  // a real tracked file: `#!/usr/bin/env -S node --stack-size=/*` opened a
  // comment that ran to the file's next `*/` and hid a live unlimited body
  // parser from the sweep with every lane green.
  // More than one spelling, and more than one terminator: pinning a single
  // literal shebang was measured leaving the repair narrowable — gating it on
  // `#!/usr/bin/env` reopened the hole on a real file with every lane green.
  for (const [shebang, terminator] of [
    ["#!/usr/bin/env -S node --x=/*", "\n"],
    ["#!/bin/sh --x=/*", "\n"],
    ["#!node --x=/*", "\n"],
    // A lone CR is the shape this module's own comment terminator names, and
    // ending the shebang at the next LF instead swallows the whole file.
    ["#!/bin/sh --x=/*", "\r"],
  ]) {
    const text = `${shebang}${terminator}import parser from "a-module";${terminator}/** doc */${terminator}parser.json();\n`;
    const view = neutralizeNonCode(text, { path: "fixture.mjs" });
    assert.equal(view.length, text.length, shebang);
    assert.ok(view.includes('import parser from "'), `${shebang}: the specifier was blanked`);
    assert.ok(view.includes("parser.json();"), `${shebang}: the call was blanked`);
    assert.ok(view.startsWith(shebang), `${shebang}: the shebang was rewritten`);
    // And the shebang span STOPS at that terminator. Running it to the next LF
    // instead does not blank the rest of the file, it COPIES it — into both
    // views at once — so the doc comment below would survive.
    assert.doesNotMatch(view, /doc/, `${shebang}: the span swallowed the file`);
  }
  // Only at offset 0, and only the first line: a `#!` anywhere else is not a
  // shebang, and the parser refuses it.
  assert.throws(
    () => neutralizeNonCode("const a = 1;\n#!/usr/bin/env node\n", { path: "fixture.mjs" }),
    /is not syntactically valid/,
  );
});

test("a `//` comment ends at any LineTerminator, not only at `\\n`", () => {
  // ECMAScript ends a single-line comment at LF, CR, U+2028 or U+2029.
  // Reading only LF was measured swallowing the statement after a U+2028 in a
  // file TypeScript parses without complaint: two top-level statements, one of
  // them invisible to the view and so to every instrument reading it.
  for (const [label, terminator] of [
    ["LF", "\n"],
    ["CR", "\r"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ]) {
    const text = `const a = 1; // note${terminator}export const S = z.string();\n`;
    const view = neutralizeNonCode(text, { path: "fixture.ts" });
    assert.equal(view.length, text.length, label);
    assert.ok(view.includes("export const S = z.string();"), `${label}: the statement was blanked`);
    assert.doesNotMatch(view, /note/, `${label}: the comment survived`);
  }
});

// --- the ScriptKind is read off the path ------------------------------------

test("the ScriptKind comes from the extension, and a wrong one is a refusal", () => {
  // `.mdx` is the ONE extension whose ScriptKind describes something other than
  // the file: MDX prose never reaches `ts`, and the kind applies to the
  // `mdxjsEsm` chunks `sourceViewFor` cuts out with MDX's own grammar
  // (ADR-0206). The tree-wide walks catch a wrong kind on every other row;
  // this is the row nothing else reads.
  assert.equal(scriptKindFor("fixture.mdx"), ts.ScriptKind.JS);
  // The measurement behind making the path a REQUIRED input: JSX read as TS is
  // a type assertion, so the same text is clean under one kind and refused
  // under the other. Reading the whole tree as TS reported 441 syntax errors.
  const jsx = "const v = <p>hi</p>;\n";
  assert.doesNotThrow(() => parseSource(jsx, "fixture.tsx"));
  assert.throws(() => parseSource(jsx, "fixture.ts"), /is not syntactically valid/);
  // And the refusal is reported AS a refusal, never as a clean read.
  assert.throws(() => neutralizeNonCode(jsx, { path: "fixture.ts" }), UnreadableSourceError);
});

// --- the shared refusal ledger ----------------------------------------------

test("the shared refusal ledger is pinned and cannot be emptied", () => {
  assert.deepEqual(UNREADABLE_SHAPES, [
    "a path whose extension names no ScriptKind, so no language can be chosen to read it",
    "source the TypeScript parser reports a syntax error in",
    "a parse the installed TypeScript reports no diagnostics for, so no parse can be called clean",
    "text whose own grammar refuses it, so the JavaScript it embeds cannot be located",
  ]);
  assert.ok(Object.isFrozen(UNREADABLE_SHAPES), "the ledger can be rewritten in place");

  // Each row, refused, and the list and the throws pinned together: a row whose
  // throw was deleted is a refusal nobody makes, and a throw whose row was
  // deleted is a refusal nobody can find.
  const witnesses = [
    () => neutralizeNonCode("const a = 1;\n", { path: "fixture.md" }),
    // TWO spellings of the missing path, because the guard has two clauses and
    // each needs a witness only IT can fail. An empty string reaches
    // `path.endsWith(...)` perfectly well and falls into the other branch of
    // this same row, which names the same ledger words — so with `path === ""`
    // dropped from the guard the lane stayed green on the row pattern alone
    // (measured by an independent judge, twice, once for each clause). The
    // sentences differ where the rows do not, so the empty-path witness is
    // pinned on ITS sentence below. `undefined` has no `.endsWith` at all, so
    // dropping the type clause stops the fixture being an
    // `UnreadableSourceError` rather than changing its words.
    () => neutralizeNonCode("const a = 1;\n", { path: undefined }),
    () => neutralizeNonCode("const a = 1;\n", { path: "" }),
    () => neutralizeNonCode("const = ;\n", { path: "fixture.ts" }),
    () => parseDiagnosticsOf({}, "fixture.ts"),
    () => parseDiagnosticsOf({ parseDiagnostics: "not an array" }, "fixture.ts"),
    () => neutralizeNonCode('import { a from "./m.mjs"\n', { path: "fixture.mdx" }),
  ];
  const rowOf = [0, 0, 0, 1, 2, 2, 3];
  assert.equal(
    witnesses.length,
    UNREADABLE_SHAPES.length + 3,
    "each ledger row has a witness, plus the two missing-path clauses and the wrong-type row",
  );
  for (const [index, witness] of witnesses.entries()) {
    assert.throws(witness, UnreadableSourceError, String(index));
    assert.throws(
      witness,
      new RegExp(escapeForRegExp(UNREADABLE_SHAPES[rowOf[index]])),
      String(index),
    );
  }
  // The row pattern cannot separate the guard's two clauses, because both
  // clauses name row 0 — so the empty-path fixture is pinned on the SENTENCE
  // only its own clause writes. Without this line, dropping `path === ""` from
  // the guard left the fixture caught by the extension branch, still an
  // `UnreadableSourceError` still naming row 0, and every lane green (measured
  // by an independent judge).
  assert.throws(() => neutralizeNonCode("const a = 1;\n", { path: "" }), /a path is required/);

  // The refusals are not vacuous: source this view CAN read comes back read, so
  // "everything throws" is not how the rows above go green.
  assert.equal(neutralizeNonCode("const a = 1;\n", { path: "fixture.ts" }), "const a = 1;\n");

  // `parseDiagnostics` carries no public type declaration, so its absence has
  // to be a refusal rather than an upgrade nobody notices: without this row a
  // TypeScript that moved it would read every file in the tree as clean.
  assert.ok(Array.isArray(parseDiagnosticsOf(parseSource("const a = 1;\n", "f.ts"), "f.ts")));

  // And the refusal has to sit on the READ PATH, not only in a helper the
  // witnesses call directly. Measured: replacing `parseDiagnosticsOf(...)` in
  // `parseSource` with a bare `sourceFile.parseDiagnostics ?? []` left all three
  // lanes at exit 0 — the row was pinned, witnessed, and bypassed. So the
  // witness drives the real reader with a TypeScript that reports nothing.
  // The line a refusal reports, pinned off line 1 so hardcoding it is red.
  try {
    neutralizeNonCode("const a = 1;\nconst b = 2;\nconst = ;\n", { path: "fixture.ts" });
    assert.fail("a syntax error was read as clean");
  } catch (error) {
    assert.ok(error instanceof UnreadableSourceError);
    assert.equal(error.line, 3);
    assert.equal(error.path, "fixture.ts");
  }

  assert.throws(
    () => neutralizeNonCode("const a = 1;\n", { path: "fixture.ts", parse: () => ({}) }),
    new RegExp(escapeForRegExp(UNREADABLE_SHAPES[2])),
    "the reader answered over a parse it could not confirm was clean",
  );
  // The seam is a witness, not a default: the ordinary call still reads.
  assert.equal(neutralizeNonCode("const a = 1;\n", { path: "fixture.ts" }), "const a = 1;\n");
});

// --- MDX is read by MDX's own grammar (ADR-0206) -----------------------------

/** Every tracked `.mdx` path — the surface the pre-view was added for. */
const trackedMdx = () => trackedFiles().filter((path) => path.endsWith(".mdx"));

/** An import written where MDX convention puts one — after the frontmatter. */
const IMPORT_LINE = 'import { commentView } from "../scripts/js-source-view.mjs";';
const FRONTMATTER_RE = /^---\n[\s\S]*?\n---\n/;

const specifiersOf = (text, path) =>
  specifierPositions(parseSource(text, path))
    .filter((row) => row.literal)
    .map((row) => row.text);

function assertViewKeepsSourceCharacters(view, text, path) {
  for (let index = 0; index < view.length; index += 1) {
    if (view[index] !== " " && view[index] !== text[index]) {
      assert.fail(`${path}: the view diverges from the source at offset ${index}`);
    }
  }
}

test("the MDX pre-view preserves offsets and lines, and hands `ts` real JavaScript", () => {
  // The claim ADR-0206 rests on, measured over the real files rather than over
  // a fixture. Before this view, all of these went to `ts.createSourceFile` as
  // `ScriptKind.JS` and every one of them carried syntax errors, so every
  // specifier read out of one was a product of error recovery.
  const paths = trackedMdx();
  assert.ok(paths.length > 20, `only ${paths.length} .mdx files enumerated`);
  let bytesRead = 0;
  for (const path of paths) {
    const text = readFileSync(join(REPO_ROOT, path), "utf8");
    bytesRead += text.length;
    let sourceFile;
    try {
      sourceFile = parseSource(text, path);
    } catch (error) {
      throw new Error(`${path} was refused: ${error.message}`);
    }
    const view = sourceFile.text;
    assert.equal(view.length, text.length, `${path}: length moved`);
    assert.equal(view.split("\n").length, text.split("\n").length, `${path}: lines moved`);
    // Every character the view keeps is the character the source has there, so
    // the ESM it hands `ts` is the ESM the file actually contains.
    assertViewKeepsSourceCharacters(view, text, path);
  }
  assert.ok(bytesRead > 100_000, `the walk read only ${bytesRead} bytes`);
});

test("the MDX pre-view reaches an import at either end, and invents none", () => {
  // The measurement the ruling turned on, run over every real file rather than
  // quoted from the spec. When it was taken, reading the 36 files tracked then as
  // `ScriptKind.JS` saw an import at the head of all 36 and at the END of only
  // 25: prose ending in a full stop makes the next `import` a property access.
  // Through MDX's own grammar the prose is blank before `ts` sees it, so both
  // ends are seen in every file.
  const paths = trackedMdx();
  const head = [];
  const tail = [];
  const bare = [];
  const lineOfPlantedTail = [];
  for (const path of paths) {
    const text = readFileSync(join(REPO_ROOT, path), "utf8");
    const frontmatter = FRONTMATTER_RE.exec(text)?.[0] ?? "";
    const atHead = `${frontmatter}${IMPORT_LINE}\n\n${text.slice(frontmatter.length)}`;
    const atTail = `${text}\n${IMPORT_LINE}\n`;
    const names = (source) => specifiersOf(source, path);
    if (names(atHead).includes("../scripts/js-source-view.mjs")) head.push(path);
    if (names(atTail).includes("../scripts/js-source-view.mjs")) tail.push(path);
    if (names(text).length > 0) bare.push(path);
    // The LINE the row reports is the line the file really has, which is the
    // whole reason the view blanks in place instead of concatenating chunks.
    const [row] = specifierPositions(parseSource(atTail, path));
    if (row !== undefined) {
      lineOfPlantedTail.push(
        row.line === atTail.slice(0, atTail.lastIndexOf(IMPORT_LINE)).split("\n").length,
      );
    }
  }
  assert.deepEqual(head, paths, "an import where MDX convention puts one was not seen");
  assert.deepEqual(tail, paths, "an import after prose was not seen");
  assert.deepEqual(bare, [], "an unaltered .mdx reported a specifier it does not contain");
  assert.deepEqual(
    lineOfPlantedTail,
    paths.map(() => true),
    "a planted import reported a line the file does not have",
  );
});

test("the MDX grammar's own refusal is the ledger's fourth row, and it is not vacuous", () => {
  // `micromark-extension-mdxjs` validates every ESM chunk with acorn before
  // handing it back, so these are refusals MDX makes rather than ones this
  // module invents. Each is RUN, and the message names the row.
  const refused = [
    ["an unterminated import", 'import { a from "./m.mjs"\n'],
    ["an import carrying a syntax error", 'import { , } from "./m.mjs";\n'],
    ["an export carrying a syntax error", 'export { , } from "./m.mjs";\n'],
    ["a JSX tag with no `>`", "# t\n\n<Foo\n"],
    ["a JSX attribute whose expression never closes", "# t\n\n<Foo bar={ />\n"],
    ["a flow expression with no closing brace", "# t\n\n{ 1 +\n"],
    ["a flow expression that is not an expression", "# t\n\n{ const a = 1; }\n"],
    ["a text expression with no closing brace", "# t\n\nvalue: {1 +\n"],
  ];
  for (const [shape, text] of refused) {
    assert.throws(() => parseSource(text, "fixture.mdx"), UnreadableSourceError, shape);
    assert.throws(
      () => parseSource(text, "fixture.mdx"),
      new RegExp(escapeForRegExp(UNREADABLE_SHAPES[3])),
      shape,
    );
  }
  // Residue, RUN rather than predicted. An unclosed JSX ELEMENT is a complaint
  // the AST layer makes and the tokenizer does not, so it reads clean here —
  // one character away from the tag shape above, which is why it is named
  // instead of left for somebody to discover.
  assert.doesNotThrow(() => parseSource("# t\n\n<Foo>\n", "fixture.mdx"));
  assert.doesNotThrow(() => parseSource("# t\n\n<a>\n</b>\n", "fixture.mdx"));

  // Not vacuous: MDX this grammar CAN read comes back read, so "everything
  // throws" is not how the rows above go green.
  assert.deepEqual(specifiersOf('import a from "./m.mjs";\n\n# t\n', "f.mdx"), ["./m.mjs"]);
  assert.deepEqual(specifiersOf("# t\n\nplain prose.\n", "f.mdx"), []);
});

test("a leading BOM does not shift the span the MDX view keeps", () => {
  // micromark's `preprocess()` strips a leading U+FEFF, so every offset it
  // reports for a file carrying one is short by exactly one character.
  // Measured before the shift was compensated: the kept span ended one
  // character early and dropped the `;` into the blanked region, leaving `ts`
  // an import statement the file does not contain.
  //
  // ONE per pass, so a doubled BOM shifts it again. Measured against the OLD
  // one-character compensation, on this fixture: two BOMs push the kept span one
  // character short, so the trailing `;` falls into the blanked region; three
  // BOMs move the line's start past `import` entirely and the span count drops
  // to ZERO, blanking the file. Neither is caught by the length or line-count
  // invariants — both hold — which is why the assertion below is on the span's
  // CONTENT. On a fixture with no trailing semicolon the one-character shift
  // truncates the string literal instead, and the diagnostics gate then reports
  // an unterminated string the file does not contain; that shape is not the
  // fixture here, and is named rather than claimed.
  //
  // Counts 2 and 3 are the two failures above; 0 and 1 are the controls, which
  // say the compensation is not just adding one unconditionally.
  const source = 'import a from "./m.mjs";\n';
  for (const count of [0, 1, 2, 3]) {
    const text = `${"﻿".repeat(count)}${source}`;
    const view = parseSource(text, "fixture.mdx").text;
    assert.equal(view.length, text.length, `${count} BOM: length moved`);
    assert.ok(view.endsWith(source), `${count} BOM: the span the view kept shifted`);
    assert.deepEqual(specifiersOf(text, "fixture.mdx"), ["./m.mjs"], `${count} BOM`);
  }
});

test("the MDX view keeps every line terminator, so CRLF and U+2028 hold their place", () => {
  // `\n` alone would turn a CRLF file's every `\r` into a space and a U+2028
  // into one too — the second is a line break to TypeScript and not to
  // `split("\n")`, so blanking it moves the two line counts apart.
  for (const [shape, text] of [
    ["CRLF", 'import a from "./m.mjs";\r\n\r\n# t\r\n'],
    ["lone CR", 'import a from "./m.mjs";\r\r# t\r'],
    ["U+2028 in prose", '# a b\n\nimport a from "./m.mjs";\n'],
    ["no trailing newline", 'import a from "./m.mjs";'],
  ]) {
    const view = parseSource(text, "fixture.mdx").text;
    assert.equal(view.length, text.length, shape);
    assert.equal(view.split("\n").length, text.split("\n").length, shape);
    for (const terminator of ["\r", " ", " "]) {
      assert.equal(
        [...view].filter((unit) => unit === terminator).length,
        [...text].filter((unit) => unit === terminator).length,
        `${shape}: a ${JSON.stringify(terminator)} was blanked`,
      );
    }
    assert.deepEqual(specifiersOf(text, "fixture.mdx"), ["./m.mjs"], shape);
  }
});

test("a multi-line import containing a blank line survives MDX's own block rule", () => {
  // The spelling a blank-line block splitter lost when one was briefly in place,
  // and the reason a hand-written grammar is the wrong instrument: the real one
  // does NOT stop the ESM block at the blank line, because acorn is what decides
  // where the statement ends. Measured, because the opposite was the plausible
  // guess — an ESM block ending at a blank line is exactly what the MDX
  // documentation leads a reader to expect.
  const split = 'import {\n  jobPairs,\n\n  jobsMapIn,\n} from "../scripts/js-source-view.mjs";\n';
  assert.deepEqual(specifiersOf(split, "docs/planted.mdx"), ["../scripts/js-source-view.mjs"]);
  const joined = 'import {\n  jobPairs,\n  jobsMapIn,\n} from "../scripts/js-source-view.mjs";\n';
  assert.deepEqual(specifiersOf(joined, "docs/planted.mdx"), ["../scripts/js-source-view.mjs"]);
});

function assertSharedModuleRead(source) {
  assert.match(source, /export function neutralizeNonCode/);
  assert.match(source, /export function commentView/);
  assert.match(source, /export function specifierPositions/);
}

// --- the module is shared, and is not a test --------------------------------

test("the four instruments import this module, and it stays importable by a non-test", () => {
  // ADR-0197: the union is worth nothing unless the instruments really read the
  // same layer, and that is a property neither of them can assert from inside.
  // Checked in the losing direction only: when an instrument stops importing
  // the view and reads through a private copy, nothing in its own suite turns
  // red (measured for each of the four), while a new importer is not a defect.
  const importers = trackedSources().filter((path) => {
    if (path === MODULE || path === SELF) return false;
    return /(^|\/)js-source-view\.mjs["']/.test(readFileSync(join(REPO_ROOT, path), "utf8"));
  });
  for (const instrument of [
    "scripts/check-absence-claims.mjs",
    "scripts/check-space-y-children.mjs",
    "scripts/check-string-limits.mjs",
    "scripts/ee-vocabulary-guard.mjs",
  ]) {
    assert.ok(importers.includes(instrument), `${instrument} no longer imports the shared view`);
  }

  // The `parse` seam exists to witness the refusals on the read path, and a
  // caller that passed one would be handing the view a parser that can lie
  // about a real file. Nothing outside a test may.
  const seamCallers = trackedSources().filter((path) => {
    if (path === MODULE || /\.test\.[cm]?[jt]sx?$/.test(path)) return false;
    const text = readFileSync(join(REPO_ROOT, path), "utf8");
    if (!/(^|\/)js-source-view\.mjs["']/.test(text)) return false;
    // `parse` in property position — `parse: fn` AND the shorthand `{ path,
    // parse }`, which has no colon and was measured walking straight past a
    // colon-only pin. Deliberately not narrowed to a call site: a wider read
    // costs a false red on an unrelated property, which is the cheap direction.
    return /\bparse\s*[:,}]/.test(text);
  });
  assert.deepEqual(seamCallers, [], "a non-test caller supplies the view's parser");

  // ADR-0197 also requires the shared layer to be a module rather than a test
  // file: every consumer imports it at module scope, and a runner dependency
  // here would make each of them a test.
  const source = readFileSync(join(REPO_ROOT, MODULE), "utf8");
  assert.doesNotMatch(
    source,
    /from\s*["']node:test["']/,
    "the shared module imports a test runner — every consumer would become a test",
  );
  // Raw text, so a future comment writing "it (" turns it red — a false red,
  // accepted knowingly, because the alternative is another hand-written lexer.
  assert.doesNotMatch(
    source,
    /\b(?:describe|it|test)\s*\(/,
    "the shared module registers a test — it must stay usable by a non-test",
  );
  // The scan read the file it claims to judge: without this, a MODULE path that
  // stopped resolving would answer "no runner import" over nothing. Both views
  // are named here, because both are what the instruments import.
  assertSharedModuleRead(source);
});

function assertSpecifierSpellingColumns(rowsOf) {
  const spellings = [
    ['import a from "./m.mjs";', true, true, "./m.mjs"],
    ["import a from './m.mjs';", true, true, "./m.mjs"],
    ["const a = await import(`./m.mjs`);", false, true, "./m.mjs"],
    ['import a from "./\\x6d.mjs";', false, true, "./m.mjs"],
    ["const a = await import(spec);", false, false, undefined],
    ['const a = await import("./" + "m.mjs");', false, false, undefined],
  ];
  for (const [source, plain, literal, text] of spellings) {
    const [row] = rowsOf(source);
    assert.equal(row.plain, plain, `plain: ${source}`);
    assert.equal(row.literal, literal, `literal: ${source}`);
    assert.equal(row.text, text, `text: ${source}`);
  }
}

// --- the specifier enumeration ----------------------------------------------

test("every specifier position the grammar has is enumerated, with its arm", () => {
  const rowsOf = (source, path = "fixture.ts") => specifierPositions(parseSource(source, path));
  const armsOf = (source, path) => rowsOf(source, path).map((row) => row.via);

  // One witness per arm, in the order `SPECIFIER_ARMS` declares them, so a
  // renamed or deleted arm is red here before it is red anywhere else.
  const witnesses = [
    ['import a from "./m.mjs";', "declaration"],
    ['import a = require("./m.mjs");', "import-equals"],
    ['const a = await import("./m.mjs");', "import-call"],
    ['const a = require("./m.mjs");', "require-identifier"],
    ['const nr = createRequire(import.meta.url);\nconst a = nr("./m.mjs");', "require-alias"],
    ['const a = module.require("./m.mjs");', "loader-property"],
    ['const a = module["require"]("./m.mjs");', "loader-element"],
  ];
  assert.deepEqual(
    witnesses.map(([, arm]) => arm),
    [...SPECIFIER_ARMS],
    "an arm has no witness, or a witness names an arm the module does not declare",
  );
  assert.ok(Object.isFrozen(SPECIFIER_ARMS), "the arm list can be rewritten in place");
  for (const [source, arm] of witnesses) {
    assert.deepEqual(armsOf(source), [arm], source);
  }
  // `export … from` is the same arm as `import`, in all four of its spellings —
  // and `ts.preProcessFile` reports the namespace form not at all.
  for (const source of [
    'export * from "./m.mjs";',
    'export * as ns from "./m.mjs";',
    'export { a } from "./m.mjs";',
    'export { default as a } from "./m.mjs";',
  ]) {
    assert.deepEqual(armsOf(source), ["declaration"], source);
  }
  // A member named `import`, which loads nothing on its own and is read anyway:
  // a wrapper whose specifier is a PARAMETER already books its own row, so a
  // caller smuggling a literal through one would otherwise add none.
  assert.deepEqual(armsOf('const a = await wrapper.import("./m.mjs");'), ["loader-property"]);

  // A specifier POSITION with nothing in it keeps its position. Losing it is
  // how a sweep clears a file it never read.
  assert.deepEqual(rowsOf("const a = require();\n"), [
    {
      raw: "<no specifier>",
      plain: false,
      literal: false,
      text: undefined,
      line: 1,
      via: "require-identifier",
    },
  ]);
  // An `export` with no `from` is not a specifier position at all — unlike a
  // call, where a missing argument is a position left empty.
  assert.deepEqual(rowsOf("const a = 1;\nexport { a };\n"), []);

  // `plain` and `literal` are separate columns because they can differ: a
  // backtick and an escape are both string-literal-LIKE, and neither is spelled
  // as its value.
  assertSpecifierSpellingColumns(rowsOf);

  // The row says WHERE and WHAT, whitespace flattened so a multi-line call
  // reads as one spelling — the form a finding is printed in.
  assert.deepEqual(rowsOf('const a = 1;\nconst b = await import(\n  "./m.mjs",\n);\n')[0], {
    raw: '"./m.mjs"',
    plain: true,
    literal: true,
    text: "./m.mjs",
    line: 3,
    via: "import-call",
  });
  assert.equal(rowsOf("const a = require(/* @vite-ignore */ `./m` + x);\n")[0].raw, "`./m` + x");

  // Depth and position: a specifier inside a function body, and one inside a
  // comment or a string, which are not positions at all.
  assert.deepEqual(armsOf('function f() {\n  return import("./m.mjs");\n}\n'), ["import-call"]);
  assert.deepEqual(rowsOf(`const s = "import a from './m.mjs'";\n`), []);
  assert.deepEqual(rowsOf('// import a from "./m.mjs";\nconst a = 1;\n'), []);
});
