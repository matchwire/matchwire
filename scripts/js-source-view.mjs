// Reading JavaScript/TypeScript source as CODE — comments, string, template
// and regular-expression literals blanked to whitespace, offsets and line
// numbers preserved — and the refusals that reading it fail-closed requires.
// Shared by every instrument that has to ask "is this text really code here?".
//
// TWO views, and each is named for what SURVIVES it: `neutralizeNonCode` keeps
// the code, `commentView` keeps the comments. Nothing here renders a mixture of
// the two (`commentView` says why).
//
// ADR-0190: a formal language this repo reads mechanically is read by ITS OWN
// PARSER, and the fail-closed throw moves out of the reader into two layers
// beneath it — the PARSER refuses text that is not the language, and an
// INTERPRETATION layer refuses text the parser reads but this view cannot map.
// JS was the last formal language here still read by a hand-written lexer, and
// that lexer had no notion of a regular expression literal: one quote inside
// one opened a pseudo-string and blanked every line below it.
//
// The damage was never theoretical. An earlier body-parser sweep
// carried an `unlexable` finding whose whole job was to notice the confusion
// and say so, and a `blindingRegexLiterals` walk to locate it — a second
// hand-written lexer stacked on the first. Underneath both, candidacy for that
// sweep still turned on whether the blanking had lost its place: measured on
// the old lexer, ONE added comment line carrying an apostrophe flipped
// `packages/harness/src/watch-pr.test.mjs` into the sweep and put two of its twelve tests
// red, with nothing in that file's own lane to say why. A guard whose verdict
// moves when a neighbouring COMMENT is edited is a guard reporting the parity
// of its lexer, not the state of the tree.
//
// What the parser gives back is the one decision a lexer cannot make on its
// own: `/` is a division sign or the start of a regular expression depending on
// the grammatical context ahead of it, and deciding that IS parsing. Everything
// this module then does is a lookup against spans the parser already located.
//
// Deliberately NOT a test file and deliberately importing nothing from
// `node:test`: every consumer imports this at module scope, and a runner
// dependency here would make each of them a test.
import { parse as micromarkParse, postprocess, preprocess } from "micromark";
import { mdxjs } from "micromark-extension-mdxjs";
import ts from "typescript";

/**
 * Shapes this view refuses, rather than answering over.
 *
 * The CANONICAL ledger for every row it carries (ADR-0197): instruments sharing
 * this reader reconcile their refusals by UNION, so a spelling any one of them
 * refuses is refused by all, and each keeps its own list only for the rows
 * nothing else refuses yet. Breaking a row here has to turn EVERY sharing lane
 * red — that mutation, not the shared import, is what the sharing claim rests
 * on.
 *
 * A list of what was MEASURED, never a proof of completeness.
 */
export const UNREADABLE_SHAPES = Object.freeze([
  "a path whose extension names no ScriptKind, so no language can be chosen to read it",
  "source the TypeScript parser reports a syntax error in",
  "a parse the installed TypeScript reports no diagnostics for, so no parse can be called clean",
  "text whose own grammar refuses it, so the JavaScript it embeds cannot be located",
]);

/**
 * A refusal from this view, as its own class so a consumer can catch THIS and
 * nothing else. A blanket `catch` around the reader would turn a real defect
 * into a tidy finding, which is the failure ADR-0190 exists to foreclose.
 */
export class UnreadableSourceError extends Error {
  constructor(message, { path, line = 1 } = {}) {
    super(message);
    this.name = "UnreadableSourceError";
    this.path = path;
    /** 1-based, so a consumer can file the refusal against a line. */
    this.line = line;
  }
}

/**
 * How a file's extension is read, checked longest-suffix-first only for
 * documentation — no shorter entry is a suffix of a longer one here, because
 * each carries its own dot (`a.mts` does not end with `.ts`).
 *
 * Measured over the 2,395 tracked JS-family files on `origin/main`
 * (87d662cfa): reading each by its extension reports ZERO syntax errors,
 * reading them all as `TS` reports 441, and reading them all as `TSX` reports
 * 6. So the ScriptKind is not a detail a default may absorb — a wrong one makes
 * this view refuse hundreds of files that are perfectly ordinary, and the path
 * is a required input for that reason.
 */
const SCRIPT_KINDS = Object.freeze([
  [".tsx", ts.ScriptKind.TSX],
  [".mts", ts.ScriptKind.TS],
  [".cts", ts.ScriptKind.TS],
  [".ts", ts.ScriptKind.TS],
  [".jsx", ts.ScriptKind.JSX],
  [".mjs", ts.ScriptKind.JS],
  [".cjs", ts.ScriptKind.JS],
  [".js", ts.ScriptKind.JS],
  // Not a claim that MDX is JavaScript. The ScriptKind applies to the ESM
  // chunks `mdxEsmView` cuts out with MDX's OWN grammar, never to the prose
  // around them — everything that is not `mdxjsEsm` is blank by the time a
  // ScriptKind is chosen at all. `JS` rather than `JSX` for the same reason
  // `.js` carries it: `ScriptKind.JS` already includes the JSX variant.
  [".mdx", ts.ScriptKind.JS],
]);

/** The extensions `scriptKindFor` can answer, in declaration order. */
export const READABLE_EXTENSIONS = Object.freeze(SCRIPT_KINDS.map(([extension]) => extension));

/**
 * The `ts.ScriptKind` a path names, refused when the extension names none.
 *
 * `ScriptKind.JS` already carries the JSX language variant, so `.jsx` and `.js`
 * differ in nothing this view can observe; the row is kept because the mapping
 * is documentation of what was decided, not of what happens to matter today.
 */
export function scriptKindFor(path) {
  if (typeof path !== "string" || path === "") {
    throw new UnreadableSourceError(
      "js-source-view: a path is required — the ScriptKind is read off its extension and " +
        `may not be defaulted (${UNREADABLE_SHAPES[0]}).`,
      { path },
    );
  }
  const found = SCRIPT_KINDS.find(([extension]) => path.endsWith(extension));
  if (found === undefined) {
    throw new UnreadableSourceError(
      `js-source-view: \`${path}\` has no extension this view can read as JavaScript or ` +
        `TypeScript — ${UNREADABLE_SHAPES[0]}.`,
      { path },
    );
  }
  return found[1];
}

/**
 * The parser's own diagnostics, refused when the installed TypeScript reports
 * none at all.
 *
 * `parseDiagnostics` is where `createSourceFile` records syntax errors, and it
 * carries no public type declaration. That is exactly why its ABSENCE has to be
 * a refusal: a release that moved it would leave this view reading every file
 * in the tree as clean, silently, and the whole point of moving fail-closed
 * into the parser is that the parser's verdict is the one being read. An
 * unreadable diagnostics list is not a clean parse.
 */
export function parseDiagnosticsOf(sourceFile, path) {
  const diagnostics = sourceFile?.parseDiagnostics;
  if (!Array.isArray(diagnostics)) {
    throw new UnreadableSourceError(
      "js-source-view: the installed TypeScript reported no `parseDiagnostics` for " +
        `\`${path}\`, so no parse can be called clean (${UNREADABLE_SHAPES[2]}).`,
      { path },
    );
  }
  return diagnostics;
}

/** 1-based line of an offset, counted the way `split("\n")` does. */
const lineAt = (text, offset) => text.slice(0, Math.max(0, offset)).split("\n").length;

/**
 * Where a `//` comment — or a shebang — ends.
 *
 * ECMAScript ends one at any LineTerminator, which is FOUR characters, not one.
 * Reading only `\n` was measured swallowing the statement after a U+2028 in a
 * file TypeScript parses without complaint — two top-level statements, one of
 * them invisible to the view and therefore to every instrument reading it.
 * `\r` is the same shape for a lone-CR file.
 */
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/g;
function endOfLine(text, from) {
  LINE_TERMINATOR_RE.lastIndex = from;
  const match = LINE_TERMINATOR_RE.exec(text);
  return match === null ? text.length : match.index;
}

/**
 * Every ECMAScript line terminator, kept VERBATIM when the MDX view blanks the
 * character around it.
 *
 * `\n` alone is not enough for a view whose only contract is that offsets and
 * lines survive it: a `.mdx` written with CRLF would have every `\r` turned
 * into a space, and a `\u2028` — which TypeScript counts as a line break and
 * `split("\n")` does not — would move the two line counts apart from each
 * other. Keeping all four costs nothing and leaves EVERY line-counting
 * convention agreeing with the original.
 */
const LINE_TERMINATORS = new Set(["\n", "\r", "\u2028", "\u2029"]);

/** The one extension read through a foreign grammar before it reaches `ts`. */
const MDX_EXTENSION = ".mdx";

/**
 * The `mdxjsEsm` spans MDX's own grammar finds, as `[start, end)` offsets into
 * `text`.
 *
 * Throws whatever micromark throws. The caller turns that into the ledger's
 * fourth row, and the reason it IS a row rather than a swallow is measured:
 * `micromark-extension-mdxjs` validates each ESM chunk with acorn before
 * handing it back, so an unterminated `import`, an `import` or `export`
 * carrying a syntax error, a JSX tag with no `>`, a JSX attribute whose
 * expression never closes, and a flow or text expression with no closing brace
 * all raise instead of being recovered from. (An unclosed JSX ELEMENT — `<Foo>`
 * with no `</Foo>` — does NOT raise: that is an AST-level complaint and this
 * layer is the tokenizer. Measured, and named here because the difference is
 * one character wide.)
 */
function mdxEsmSpans(text) {
  const events = postprocess(
    micromarkParse({ extensions: [mdxjs()] })
      .document()
      .write(preprocess()(text, undefined, true)),
  );
  const spans = [];
  for (const [kind, token] of events) {
    if (kind === "enter" && token.type === "mdxjsEsm") {
      spans.push([token.start.offset, token.end.offset]);
    }
  }
  return spans;
}

/**
 * `.mdx` with everything but its ESM blanked, same length and same lines.
 *
 * MDX is a formal language this repo reads mechanically, and a JavaScript
 * parser is the wrong reader for it. Handed to `ts.createSourceFile` as
 * `ScriptKind.JS`, 36 of 36 tracked `.mdx` files carry syntax errors (49 to
 * 1,111 of them per file, measured on `2d95e771b`), so every specifier read out
 * of an `.mdx` that way is a product of error recovery.
 *
 * Adding `.mdx` to the ScriptKind table alone would have changed none of that:
 * `parseSource` has a SECOND gate, and the same 36 files fail it. What this
 * view does instead is hand the shared parser real JavaScript — the `mdxjsEsm`
 * chunks, exactly as written, with every other character replaced by a space
 * and every line terminator kept. So no gate is bypassed: the text `ts` reads
 * IS JavaScript, and the diagnostics it reports are about JavaScript.
 *
 * The BOM is handled here rather than left to micromark, and that is not
 * tidiness: `preprocess()` strips a leading U+FEFF, so every offset it reports
 * for a file carrying one is short by exactly one character. Measured — the
 * kept span for `\uFEFFimport a from "./m.mjs";` ended one character early and
 * dropped the semicolon into the blanked region. A LOOP rather than one
 * character, because `preprocess()` strips one per pass and a doubled BOM
 * shifted the span again: an independent judge measured the second one turning
 * `import a from "./m.mjs"` into `import a from "./m.mjs` and the diagnostics
 * gate reporting an unterminated string the file does not contain.
 */
function mdxEsmView(text, path) {
  let bom = 0;
  while (text.charCodeAt(bom) === 0xfeff) bom += 1;
  let spans;
  try {
    spans = mdxEsmSpans(text.slice(bom));
  } catch (error) {
    throw new UnreadableSourceError(
      `js-source-view: \`${path}\` is not readable as MDX — ` +
        `${error?.reason ?? error?.message} (${UNREADABLE_SHAPES[3]}).`,
      { path, line: error?.place?.line ?? error?.line ?? 1 },
    );
  }
  let out = "";
  let index = 0;
  const blank = (upTo) => {
    while (index < upTo) {
      out += LINE_TERMINATORS.has(text[index]) ? text[index] : " ";
      index += 1;
    }
  };
  for (const [start, end] of spans) {
    blank(start + bom);
    out += text.slice(index, end + bom);
    index = end + bom;
  }
  blank(text.length);
  return out;
}

/**
 * The text the shared parser reads for a path — the source itself for
 * JavaScript and TypeScript, and the ESM-only view above for MDX.
 *
 * ADR-0206: a formal language that EMBEDS JavaScript enters this reader through
 * a pre-view written in that language's own grammar. Declaring it JavaScript
 * and refusing it outright are the two shapes this replaces, and both were
 * measured on `.mdx` — the first changes no verdict because the diagnostics
 * gate catches the same files, and the second throws away reach this view keeps.
 *
 * Same length and same line count as its input, always: it is the contract
 * `neutralizeNonCode` and `commentView` already hold, and the one that lets
 * `specifierPositions` report a line number the original file really has.
 */
function sourceViewFor(text, path) {
  if (typeof path === "string" && path.endsWith(MDX_EXTENSION)) return mdxEsmView(text, path);
  return text;
}

/**
 * One parse, refused when the text is not the language at all.
 *
 * Not a SPELLING refusal — which errors the parser can raise is the parser's
 * list rather than one this module enumerates. What makes it fail-closed is
 * that every question asked of a view built over text the parser could not read
 * is answered, silently, by whatever the recovery happened to produce.
 *
 * `parse` exists so the refusals can be WITNESSED on the real read path, and
 * for no other reason. `typescript`'s exports are non-configurable, so a test
 * cannot reach this call any other way — and without reaching it, the
 * missing-diagnostics row is witnessed only on the helper: measured, replacing
 * `parseDiagnosticsOf(...)` below with a bare `sourceFile.parseDiagnostics ?? []`
 * deleted that refusal with all three lanes still at exit 0. It widens nothing:
 * the caller here is the instrument, and the input under scrutiny is a FILE,
 * which has no way to supply a parser.
 */
export function parseSource(text, path, { parse = ts.createSourceFile } = {}) {
  // Order is the ledger's order, and it is load-bearing: the extension gate
  // decides WHICH language reads the file, so it has to answer before a foreign
  // grammar is asked to find JavaScript inside it.
  const kind = scriptKindFor(path);
  const view = sourceViewFor(text, path);
  const sourceFile = parse(path, view, ts.ScriptTarget.Latest, false, kind);
  const [first] = parseDiagnosticsOf(sourceFile, path);
  if (first !== undefined) {
    throw new UnreadableSourceError(
      `js-source-view: \`${path}\` is not syntactically valid — ` +
        `${ts.flattenDiagnosticMessageText(first.messageText, " ")} ` +
        `(${UNREADABLE_SHAPES[1]}).`,
      // The view, not the source: it is what the parser indexed into. They agree
      // character for character on every line terminator, so the number is the
      // same one the original file carries — which is the whole point of the
      // same-length contract.
      { path, line: lineAt(view, first.start ?? 0) },
    );
  }
  return sourceFile;
}

function isBlankedLiteral(node) {
  return (
    ts.isStringLiteralLike(node) ||
    node.kind === ts.SyntaxKind.RegularExpressionLiteral ||
    ts.isTemplateExpression(node) ||
    // A template literal TYPE — `` `${string}/*` `` — carries raw text in
    // `TemplateHead`/`Middle`/`Tail` nodes, which are neither string literals
    // nor a `TemplateExpression`. Missing it put a `/*` into code position and
    // blanked the rest of the file: measured hiding both an unbounded boundary
    // `z.string()` and a live unlimited `express.json()`, biome-clean and with
    // zero parse errors. These two node kinds are the only ones in the grammar
    // that hold template text.
    ts.isTemplateLiteralTypeNode(node)
  );
}

/**
 * Every literal span the view has to hide, in source order and non-overlapping.
 *
 * `kind: "blank"` blanks the span's contents; `kind: "verbatim"` copies it,
 * which is what JSX text needs — it is not a literal and must not be blanked,
 * but it is also not code, so a `/*` sitting in it must not open a comment.
 *
 * The walk never descends into a span it has already taken, so a string inside
 * a template interpolation is covered by the template rather than recorded
 * twice. Blanking a template WHOLE, interpolations included, is the behaviour
 * the hand-written reader had and the callers depend on: a length ceiling never
 * legitimately lives inside one.
 */
function literalSpans(sourceFile, text) {
  const spans = [];
  // A shebang is TRIVIA, not a node, so no walk of the tree reaches it — and a
  // `/*` inside one opened a comment that ran to the file's next `*/`, hiding
  // everything between. Measured on a real tracked file:
  // `#!/usr/bin/env -S node --stack-size=/*` above an `import express` hid a
  // live unlimited `express.json()` with all three lanes green. It is copied
  // verbatim rather than blanked, for the same reason JSX text is: it is not
  // code, and nothing may read it as code.
  if (text.startsWith("#!")) spans.push({ start: 0, end: endOfLine(text, 0), kind: "verbatim" });
  const visit = (node) => {
    if (isBlankedLiteral(node)) {
      spans.push({
        start: node.getStart(sourceFile),
        end: node.end,
        // A regex literal's closing `/` is followed by its flags, and keeping a
        // bare flag letter would put an identifier into the code view that the
        // source does not contain. Strings and templates keep both delimiters.
        keepTail: node.kind !== ts.SyntaxKind.RegularExpressionLiteral,
        kind: "blank",
      });
      return;
    }
    if (ts.isJsxText(node)) {
      spans.push({ start: node.pos, end: node.end, kind: "verbatim" });
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return spans.sort((a, b) => a.start - b.start);
}

/**
 * One walk, rendering whichever view `survivor` names.
 *
 * Both views are byte-for-byte the same length and line count as the input, so
 * every offset a caller holds points at the same character in either. They
 * differ in nothing but WHICH regions are copied, which is why they are one
 * walk: where a comment starts is the same question for both, and a second copy
 * of that answer is a second place for it to drift.
 *
 * The one decision left outside the parser is that `//` and `/*` OUTSIDE every
 * span above start a comment. That is not the ambiguity a lexer loses to: the
 * `/` that could have been a regular expression is already inside a span the
 * parser located, and ECMAScript has no empty regular expression, so a `/`
 * immediately followed by `/` in code position is a comment by the grammar
 * rather than by a guess. What that decision DOES depend on is the span list
 * being complete, and it has been incomplete once: template literal types were
 * missing, and a `/*` inside one opened a comment that ran to the end of the
 * file. Every node kind carrying raw text belongs in `literalSpans`.
 */
function renderView(text, sourceFile, { survivor }) {
  const commentsSurvive = survivor === "comments";
  const spans = literalSpans(sourceFile, text);
  let out = "";
  let index = 0;
  let next = 0;
  const blank = (upTo) => {
    while (index < upTo && index < text.length) {
      out += text[index] === "\n" ? "\n" : " ";
      index += 1;
    }
  };
  const copy = (upTo) => {
    while (index < upTo && index < text.length) {
      out += text[index];
      index += 1;
    }
  };
  const consumeComment = commentsSurvive ? copy : blank;
  const consumeCode = commentsSurvive ? blank : copy;
  while (index < text.length) {
    const span = spans[next];
    if (span !== undefined && index >= span.start) {
      next += 1;
      // Unreachable while the walk stops at the outermost span it takes, which
      // is what keeps sibling spans disjoint. Kept as the invariant's floor: if
      // a future span source ever nests, the alternative is one character of a
      // literal copied into the code view rather than a loud failure.
      if (span.end <= index) continue;
      // NOTHING the parser placed in a span is a comment — not a literal's
      // contents, not its delimiters, and not the verbatim spans either. The
      // comment view blanks every span whole, and that single line is what
      // shuts jsx text and the shebang out of it. Structural rather than
      // enumerated: a span source added later is closed the day it is added.
      if (commentsSurvive) {
        blank(span.end);
        continue;
      }
      if (span.kind === "verbatim") {
        copy(span.end);
        continue;
      }
      copy(index + 1); // opening delimiter
      blank(span.keepTail ? span.end - 1 : span.end);
      copy(span.end); // closing delimiter, where the literal has one
      continue;
    }
    const pair = text[index] + (text[index + 1] ?? "");
    if (pair === "//") {
      consumeComment(endOfLine(text, index));
      continue;
    }
    if (pair === "/*") {
      // The unterminated case is unreachable: TypeScript reports `'*/' expected.`
      // for it, so the parse is refused before any view is built (measured). It
      // is the same floor as above — the refusal is the guard, this is what
      // happens if the refusal ever moves.
      const end = text.indexOf("*/", index + 2);
      const afterComment = end === -1 ? text.length : end + 2;
      consumeComment(afterComment);
      continue;
    }
    consumeCode(index + 1);
  }
  return out;
}

/**
 * The source with comments and literal CONTENTS blanked, so what is left is
 * what the parser put in code position.
 *
 * Jsx text and a shebang are copied VERBATIM here, because they are not
 * literals and blanking them would hide characters the source really contains
 * from a view whose whole job is to over-report rather than under-report.
 *
 * Refuses rather than guesses: an unknown extension, a syntax error, or a
 * TypeScript that reports no diagnostics all throw `UnreadableSourceError`.
 */
export function neutralizeNonCode(text, { path, parse } = {}) {
  const sourceFile = parseSource(text, path, { parse });
  // `sourceFile.text` rather than `text`, which are the SAME string for every
  // extension but `.mdx`. There the parser read a view, and rendering over the
  // raw source instead would ask "is this a comment?" of MDX prose the parser
  // never looked at — a `//` in a sentence opening one, on spans located in a
  // different string.
  return renderView(sourceFile.text, sourceFile, { survivor: "code" });
}

/**
 * The mirror image: only what the parser put INSIDE a comment survives, and
 * every other region — code, literals, jsx text, the shebang — is blanked.
 *
 * This is the view a `// <marker>:` escape is matched against, and it is a
 * separate view rather than a flag on the one above for a measured reason:
 * a code view told to keep its comments too keeps the verbatim spans
 * as well, and `<p>// unbounded-string: x</p>` then reads to a line matcher
 * exactly as a real comment does. The escape READ THROUGH THIS MODULE — the
 * boundary string ceilings' — could be forged out of jsx prose or a shebang, on
 * real swept extensions under real swept roots, with every lane green. (The
 * repo spells other markers the same way, `clock-free:` and `copy-free:` among
 * them; those match raw lines, share no view with this module, and are outside
 * both the defect and this repair.)
 *
 * Asking for "the comments" instead of "the code, plus the comments" is what
 * closes that, and it closes it structurally: the answer is a span the parser
 * located, so a region that is neither code nor comment has nowhere to be
 * copied FROM.
 *
 * Fails LOUD in the direction it can fail: a comment view that came back empty
 * would strip every live escape in the tree at once and the sweeps would erupt.
 * The quiet direction is the opposite one — copying more than the comments —
 * which is why the guards pin the forgeries as RED rather than pinning the
 * genuine escapes as green.
 */
export function commentView(text, { path, parse } = {}) {
  const sourceFile = parseSource(text, path, { parse });
  return renderView(sourceFile.text, sourceFile, { survivor: "comments" });
}

// --- where the grammar puts a module specifier -------------------------------
//
// ADR-0197 keeps domain judgement per-instrument: `plain` and `literal` are
// both columns on the row, and which of them to read is left to the caller.

/** What a specifier POSITION holding no argument at all is recorded as. */
const NO_SPECIFIER = "<no specifier>";

/** The names a MEMBER call can carry that mean "load this specifier". */
const LOADER_NAMES = new Set(["require", "import"]);

/**
 * Which ARM of the grammar a row was read off.
 *
 * A row carries it so a caller can ask what a WALK found rather than only what
 * it returned — the shape an anti-vacuity pin needs: "these positions are
 * readable and the tree holds none of them" is a different claim from "the
 * reader returned the same list as before", and only the first one says the
 * second is a fact somebody chose.
 *
 * Structural, never domain: every value names a spelling in the grammar.
 */
export const SPECIFIER_ARMS = Object.freeze([
  "declaration",
  "import-equals",
  "import-call",
  "require-identifier",
  "require-alias",
  "loader-property",
  "loader-element",
]);

/**
 * A specifier read as a string literal whose SPELLING in the source is the
 * quoted value itself.
 *
 * Two parts, because `ts.isStringLiteralLike` is only the first one and it
 * passes two of the three shapes a raw-text reader has to report — a
 * backtick-quoted specifier is a `NoSubstitutionTemplateLiteral`, and an
 * escaped one (`\x73` for `s`) is a `StringLiteral` whose text is not its
 * spelling. Both were measured loading the real express. The row carries this
 * BESIDE `literal`, so a caller that resolves values instead of reading
 * spellings is not handed the narrower answer.
 */
const isPlainStringLiteral = (node, text, sourceFile) => {
  if (node === undefined || !ts.isStringLiteral(node)) return false;
  const raw = text.slice(node.getStart(sourceFile), node.end);
  const quotedValue = raw[0] + node.text + raw[0];
  return raw === quotedValue;
};

/**
 * The arm a CALLEE names, or `undefined` when it names no loader at all.
 *
 * `module.require(…)` and `require.main.require(…)` are Node's own APIs and
 * load a module outright — there is no inner call carrying the specifier, so
 * missing them loses the position entirely. An independent judge measured
 * exactly that: with only the bare identifier read, a `.cts` spelling
 * `module.require("exp" + "ress")` left a sweep with NO finding and seated a
 * live unlimited parser. Every escape that surface has met is a name the CALLER
 * picked, and a loader reached through a member is one more.
 *
 * `import` rides along on the MEMBER forms only — a bare identifier `import` is
 * not spellable, and the language's own dynamic import arrives as
 * `ImportKeyword`. Reading `wrapper.import(x)` over-reports, which is the
 * direction every caller here takes, and the argument for it is measured: a
 * wrapper whose specifier is a PARAMETER already books its own row, so a caller
 * smuggling through it adds NO new row and its seat stays invisible. One name
 * the caller picks is NOT residue either, because the tree says where it came
 * from: `createRequire(…)` hands back a require function, so whatever a
 * declaration binds it to is one (`requireAliases`).
 *
 * Residue, stated rather than closed. A NAME is all this reads, so every
 * spelling that hides the name defeats it: `const r = module.require; r(spec)`
 * (bound by hand rather than by `createRequire`), `module["req" + "uire"](spec)`
 * and `` module[`req${x}uire`](spec) `` (the key is computed),
 * `(0, module.require)(spec)` (the callee is an expression),
 * `module.constructor._load(spec)` (a different name entirely), and
 * `import { createRequire as cr }` (the factory renamed, which the binding read
 * below keys on by spelling). NOTHING chases any of them. A hand-bound
 * `$require(spec)` is the same class: a rule keyed on how a name ENDS is the
 * cleverer question this surface keeps losing to, so it is named here instead.
 */
const loaderArm = (callee, aliases) => {
  if (ts.isIdentifier(callee)) {
    if (callee.text === "require") return "require-identifier";
    return aliases.has(callee.text) ? "require-alias" : undefined;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    return LOADER_NAMES.has(callee.name.text) ? "loader-property" : undefined;
  }
  if (ts.isElementAccessExpression(callee)) {
    const key = callee.argumentExpression;
    // The key is `Expression`, never optional, and TypeScript synthesises an
    // empty identifier for `module[]("x")` rather than leaving it out (measured
    // on 5.9.3) — so the `undefined` arm is a floor, not a case.
    // `isStringLiteralLike` rather than `isStringLiteral`: `` module[`require`] ``
    // is a NoSubstitutionTemplateLiteral whose text is still `require`, and it
    // loads. Only the TEXT is read here, so an escape in the KEY is no escape.
    if (key === undefined || !ts.isStringLiteralLike(key)) return undefined;
    return LOADER_NAMES.has(key.text) ? "loader-element" : undefined;
  }
  return undefined;
};

/**
 * Local names a declaration binds to `createRequire(…)`.
 *
 * Read off the TREE. One set per FILE, so a name bound in one function is read
 * as a loader in every other — over-reporting, which is the direction this
 * enumeration takes everywhere. `let nr; nr = createRequire(url)` and
 * `(createRequire)(url)` are not declarations and are not read;
 * `const { x } = createRequire(…)` binds no loader and is correctly ignored.
 */
function requireAliases(sourceFile) {
  const names = new Set();
  const isCreateRequire = (node) => {
    if (ts.isIdentifier(node)) return node.text === "createRequire";
    if (ts.isPropertyAccessExpression(node)) return node.name.text === "createRequire";
    return false;
  };
  const walk = (node) => {
    const isBoundToCreateRequire =
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      ts.isCallExpression(node.initializer) &&
      isCreateRequire(node.initializer.expression);
    if (isBoundToCreateRequire) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(sourceFile, walk);
  return names;
}

/**
 * Every specifier position the grammar has, in source order, one row each.
 *
 * The tree is the ONLY input: `ts.SourceFile` carries its own text, and a text
 * passed beside it that is not the tree's would give silently wrong rows.
 *
 * | field     | what it says                                                      |
 * | --------- | ----------------------------------------------------------------- |
 * | `raw`     | the spelling in the source, whitespace flattened; `<no specifier>` |
 * | `plain`   | a `StringLiteral` whose spelling IS its value                      |
 * | `literal` | `ts.isStringLiteralLike` — a value the parser can resolve          |
 * | `text`    | that resolved value, or `undefined`                                |
 * | `line`    | 1-based line of the position                                       |
 * | `via`     | which arm of `SPECIFIER_ARMS` read it                              |
 *
 * A CALL whose argument list is empty is a position left EMPTY and is reported
 * as one, because losing the position is how a sweep clears a file it never
 * read. An `export { json };` carries no `from` and is not a specifier position
 * at all, so nothing is recorded for it.
 */
export function specifierPositions(sourceFile) {
  const { text } = sourceFile;
  const aliases = requireAliases(sourceFile);
  const rows = [];
  const take = (node, at, via) => {
    const start = (node ?? at).getStart(sourceFile);
    const literal = node !== undefined && ts.isStringLiteralLike(node);
    rows.push({
      raw: node === undefined ? NO_SPECIFIER : text.slice(start, node.end).replace(/\s+/g, " "),
      plain: isPlainStringLiteral(node, text, sourceFile),
      literal,
      text: literal ? node.text : undefined,
      line: text.slice(0, start).split("\n").length,
      via,
    });
  };
  const walk = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier !== undefined) take(node.moduleSpecifier, node, "declaration");
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      take(node.moduleReference.expression, node, "import-equals");
    } else if (ts.isCallExpression(node)) {
      const via =
        node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? "import-call"
          : loaderArm(node.expression, aliases);
      if (via !== undefined) take(node.arguments[0], node, via);
    }
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(sourceFile, walk);
  return rows;
}
