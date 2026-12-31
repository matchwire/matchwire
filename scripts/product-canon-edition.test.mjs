import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as micromarkParse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CANON_PATH = join(REPO_ROOT, "docs", "product-canon.md");

/** Lower-case whole words the community canon never carries. */
const COMMERCIAL_WORDS = [
  "bill",
  "billed",
  "billing",
  "charge",
  "charges",
  "charged",
  "charging",
  "credit",
  "credits",
  "pay",
  "pays",
  "paid",
  "payment",
  "payments",
  "purchase",
  "purchases",
  "purchased",
  "price",
  "prices",
  "pricing",
  "invoice",
  "invoices",
  "subscription",
  "subscriptions",
  "quota",
  "stripe",
  "enterprise",
];
/** The one case-sensitive token: the edition's two-letter name, upper-case only. */
const EDITION_TOKEN = "EE";
/** `## ` headings the canon has today (eight sections); fewer means the document changed shape. */
const HEADING_FLOOR = 8;
/** micromark token types the canon is not allowed to carry: code blocks, character references, raw HTML. */
const REFUSED_TOKENS = new Set([
  "codeFenced",
  "codeIndented",
  "characterReference",
  "htmlFlow",
  "htmlText",
]);
/** Characters that split or hide a word without showing: every Unicode format (`Cf`) or combining (`M`) character. */
const INVISIBLE_CHARACTERS = /[\p{Cf}\p{M}]/u;

/** micromark's event stream for a GFM document (the canon's grammar). */
function markdownEvents(text) {
  return postprocess(
    micromarkParse({ extensions: [gfm()] })
      .document()
      .write(preprocess()(text, undefined, true)),
  );
}

/**
 * The canon's `## ` heading count, or a refusal (`{ refused: <reason> }`) when
 * the document carries a code block, a character reference, raw HTML or a
 * format / combining character.
 */
function shapeOf(text) {
  const invisible = INVISIBLE_CHARACTERS.exec(text);
  if (invisible) {
    const line = text.slice(0, invisible.index).split("\n").length;
    const codePoint = invisible[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
    return {
      refused: `invisible character U+${codePoint} at line ${line} — this guard reads plain prose only and refuses a canon that carries one`,
    };
  }
  const events = markdownEvents(text);
  let headings = 0;
  for (const [kind, token] of events) {
    if (kind !== "enter") continue;
    if (REFUSED_TOKENS.has(token.type)) {
      return {
        refused: `${token.type} at line ${token.start.line} — this guard reads plain prose only and refuses a canon that carries code, a character reference or raw HTML`,
      };
    }
    if (token.type === "atxHeading") {
      const marker = text.slice(token.start.offset, token.end.offset);
      if (/^##\s/.test(marker)) headings += 1;
    }
  }
  return { headings };
}

/**
 * Every commercial word present in `text`, as `{ word, line }` pairs sorted by
 * line then word. A word matches only whole: bounded by a non-letter or the
 * line's edge, compared lower-case; `EE` is compared as written.
 */
function commercialWordsIn(text) {
  const hits = [];
  const bounded = (word, flags) => new RegExp(`(^|[^a-z])${word}(?=[^a-z]|$)`, flags);
  for (const { line, text: raw } of text.split("\n").map((t, i) => ({ line: i + 1, text: t }))) {
    for (const word of COMMERCIAL_WORDS) {
      if (bounded(word, "i").test(raw)) hits.push({ word, line });
    }
    if (new RegExp(`(^|[^A-Za-z])${EDITION_TOKEN}(?=[^A-Za-z]|$)`).test(raw)) {
      hits.push({ word: EDITION_TOKEN, line });
    }
  }
  return hits.sort((a, b) => a.line - b.line || a.word.localeCompare(b.word));
}

/**
 * The floor violations of a canon at `path`: the file must exist, carry at
 * least `HEADING_FLOOR` `## ` headings, and carry no code block, character
 * reference, raw HTML or format / combining character. Returns `[]` when sound.
 */
function canonFloorViolations(path) {
  if (!existsSync(path)) return [`${path} is missing`];
  const shape = shapeOf(readFileSync(path, "utf8"));
  if (shape.refused) return [shape.refused];
  if (shape.headings < HEADING_FLOOR) {
    return [`${shape.headings} "## " headings, below the floor of ${HEADING_FLOOR}`];
  }
  return [];
}

describe("the community product canon", () => {
  it("the community canon carries no commercial vocabulary", () => {
    assert.deepEqual(canonFloorViolations(CANON_PATH), []);
    const hits = commercialWordsIn(readFileSync(CANON_PATH, "utf8"));
    assert.deepEqual(
      hits,
      [],
      `docs/product-canon.md carries commercial vocabulary: ${hits
        .map((hit) => `${hit.word}@${hit.line}`)
        .join(", ")} — the commercial edition's canon lives in the private repository`,
    );
  });

  it("every banned word planted alone is the only word returned", () => {
    for (const word of COMMERCIAL_WORDS) {
      const planted = `The company reads a ${word} on this line.`;
      assert.deepEqual(commercialWordsIn(planted), [{ word, line: 1 }], `planted "${word}"`);
      const capitalised = word[0].toUpperCase() + word.slice(1);
      assert.deepEqual(
        commercialWordsIn(`${capitalised} opens the sentence.`),
        [{ word, line: 1 }],
        `planted "${capitalised}"`,
      );
    }
    assert.deepEqual(commercialWordsIn("Only the EE adds this scene."), [
      { word: EDITION_TOKEN, line: 1 },
    ]);
    assert.deepEqual(commercialWordsIn("A first line.\n\nA second line that pays."), [
      { word: "pays", line: 3 },
    ]);
  });

  it("partial matches stay silent", () => {
    const silent = [
      "The person writes free text here.",
      "The candidate is credited with the entry.",
      "A charger sits on the desk.",
      "The candidate was discharged from the earlier role.",
      "Free, see, need, agree: the pair of letters inside a word is not the edition.",
    ].join("\n");
    assert.deepEqual(commercialWordsIn(silent), []);
  });

  describe("floor", () => {
    const root = mkdtempSync(join(tmpdir(), "product-canon-"));
    after(() => rmSync(root, { recursive: true, force: true }));
    const headings = (n) =>
      Array.from({ length: n }, (_, i) => `## ${i + 1}. Section\n\nProse.\n`).join("\n");

    it("a missing canon is red", () => {
      const path = join(root, "missing.md");
      assert.match(canonFloorViolations(path).join("\n"), /is missing/);
    });

    it("fewer headings than the floor is red", () => {
      const path = join(root, "short.md");
      writeFileSync(path, `# Product canon\n\n${headings(HEADING_FLOOR - 1)}`);
      assert.match(canonFloorViolations(path).join("\n"), /below the floor/);
      const sound = join(root, "sound.md");
      writeFileSync(sound, `# Product canon\n\n${headings(HEADING_FLOOR)}`);
      assert.deepEqual(canonFloorViolations(sound), []);
    });

    it("a code fence or an indented block is refused, not scanned", () => {
      const fenced = join(root, "fenced.md");
      writeFileSync(
        fenced,
        `# Product canon\n\n${headings(HEADING_FLOOR)}\n\`\`\`\nbilling\n\`\`\`\n`,
      );
      assert.match(canonFloorViolations(fenced).join("\n"), /codeFenced at line/);
      const indented = join(root, "indented.md");
      writeFileSync(indented, `# Product canon\n\n${headings(HEADING_FLOOR)}\n    billing\n`);
      assert.match(canonFloorViolations(indented).join("\n"), /codeIndented at line/);
    });

    it("a character reference, raw HTML or an invisible character is refused, not scanned", () => {
      const cases = [
        ["reference.md", "They &#112;ay companies.", /characterReference at line/],
        ["comment.md", "<!-- billing -->", /htmlFlow at line/],
        ["tag.md", "A <span>billing</span> word.", /htmlText at line/],
        ["soft-hyphen.md", "They pa\u00ADy companies.", /invisible character U\+00AD at line/],
        ["cgj.md", "They pa\u034Fy companies.", /invisible character U\+034F at line/],
      ];
      for (const [name, planted, expected] of cases) {
        const path = join(root, name);
        writeFileSync(path, `# Product canon\n\n${headings(HEADING_FLOOR)}\n${planted}\n`);
        assert.match(canonFloorViolations(path).join("\n"), expected, name);
      }
    });

    it("a code span is prose: the canon's file names pass, a banned word inside one fires", () => {
      const span = join(root, "span.md");
      writeFileSync(span, `# Product canon\n\n${headings(HEADING_FLOOR)}\nSee \`AGENTS.md\`.\n`);
      assert.deepEqual(canonFloorViolations(span), []);
      assert.deepEqual(commercialWordsIn("Read the `credit` in a span."), [
        { word: "credit", line: 1 },
      ]);
    });
  });
});
