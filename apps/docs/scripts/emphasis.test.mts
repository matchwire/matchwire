import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { micromark } from "micromark";
import { frontmatter, frontmatterHtml } from "micromark-extension-frontmatter";
import { gfm } from "micromark-extension-gfm";
import { mdxjs } from "micromark-extension-mdxjs";
import { parseFragment } from "parse5";

// An emphasis marker the Markdown grammar could not open or close is printed
// as it stands: a reader sees `**` in the sentence. CommonMark refuses a marker
// whose inner side is punctuation (a corner bracket, a full-width parenthesis)
// while its outer side is a letter, which is how Japanese and Chinese prose is
// written; an escaped marker is text from the start. Every page is read with
// the grammar the site renders with, and no marker may survive as text outside
// code.

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "content", "docs");
const MARKER = "**";
const CONTEXT = 12;
const VERBATIM = new Set(["code", "pre"]);

type HtmlNode = { nodeName: string; value?: string; childNodes?: HtmlNode[] };

function collectMdx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectMdx(full));
    else if (entry.endsWith(".mdx")) out.push(full);
  }
  return out;
}

function literalMarkers(mdx: string): string[] {
  const html = micromark(mdx, {
    extensions: [frontmatter(), gfm(), mdxjs()],
    htmlExtensions: [frontmatterHtml()],
  });
  const found: string[] = [];
  function visit(node: HtmlNode): void {
    if (VERBATIM.has(node.nodeName)) return;
    if (node.nodeName === "#text" && node.value !== undefined) {
      const text = node.value;
      for (
        let at = text.indexOf(MARKER);
        at !== -1;
        at = text.indexOf(MARKER, at + MARKER.length)
      ) {
        found.push(text.slice(Math.max(0, at - CONTEXT), at + MARKER.length + CONTEXT));
      }
    }
    for (const child of node.childNodes ?? []) visit(child);
  }
  visit(parseFragment(html) as HtmlNode);
  return found;
}

test("no docs page prints ** as text in its prose", () => {
  const files = collectMdx(DOCS_ROOT);
  assert.notEqual(files.length, 0, `no .mdx page found under ${DOCS_ROOT}`);
  const failures = files.flatMap((file) =>
    literalMarkers(readFileSync(file, "utf8")).map(
      (context) => `${relative(DOCS_ROOT, file)}: …${context.replace(/\s+/g, " ")}…`,
    ),
  );
  assert.deepEqual(
    failures,
    [],
    `${MARKER} is printed as text instead of making the words bold. Write an emphasis that touches a bracket or a parenthesis as <strong>…</strong>.`,
  );
});
