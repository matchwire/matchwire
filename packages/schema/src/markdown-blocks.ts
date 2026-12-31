/**
 * The product's deliberately small Markdown grammar — three block forms
 * (`### ` heading, `- ` list item, paragraph) and one inline form
 * (`**strong**`). Unsupported syntax stays literal text.
 *
 * ONE parser, two renderers: the web's React `Markdown` component draws the
 * block list this module parses, and {@link renderMarkdownBlocksHtml} writes
 * the same block list as an HTML string for the Google JobPosting
 * `description`. Because both read one parse, the HTML a crawler receives
 * inside the JSON-LD and the body a person reads on the page cannot disagree
 * on where a heading, a list or an emphasis is (ADR-0082's "one public
 * model" applied to the description's shape).
 *
 * Input HTML is TEXT under this grammar — a `<script>` in a posting body is a
 * paragraph that happens to contain angle brackets, exactly as React renders
 * it — so the HTML renderer ESCAPES every text node rather than sanitizing a
 * markup it never parsed.
 */

export type MarkdownBlock =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

/** Parses the three supported block forms line by line. */
export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let list: string[] | null = null;
  for (const rawLine of String(text).split("\n")) {
    const line = rawLine.trimEnd();
    if (line.trim() === "") {
      list = null;
      continue;
    }
    if (line.startsWith("### ")) {
      list = null;
      blocks.push({ kind: "heading", text: line.slice(4) });
    } else if (line.startsWith("- ")) {
      if (list === null) {
        list = [];
        blocks.push({ kind: "list", items: list });
      }
      list.push(line.slice(2));
    } else {
      list = null;
      blocks.push({ kind: "paragraph", text: line });
    }
  }
  return blocks;
}

/** The strong-emphasis split the React renderer uses: odd parts are emphasized. */
export const MARKDOWN_STRONG_PATTERN = /\*\*([^*]+)\*\*/g;

/** The five characters HTML text and attribute contexts need escaped. */
const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape a text node for HTML: `& < > " '` become entity references, nothing else changes. */
export function escapeHtmlText(text: string): string {
  return text.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

/** Inline rendering: `**strong**` → `<strong>`, every text part escaped. */
function inlineHtml(text: string): string {
  return text
    .split(MARKDOWN_STRONG_PATTERN)
    .map((part, index) =>
      part === ""
        ? ""
        : index % 2 === 1
          ? `<strong>${escapeHtmlText(part)}</strong>`
          : escapeHtmlText(part),
    )
    .join("");
}

/**
 * Render a Markdown body as an HTML string over the SAME block list the
 * React renderer draws: `<h3>`, `<ul><li>`, `<p>`, `<strong>` — the tags a
 * job-search crawler reads (`<p>`/`<ul>`/`<li>`; the heading and the emphasis
 * are harmless). No attributes, no classes, no other tag can appear; a body
 * that parses to no block renders the empty string.
 */
export function renderMarkdownBlocksHtml(text: string): string {
  return parseMarkdownBlocks(text)
    .map((block) => {
      if (block.kind === "heading") return `<h3>${inlineHtml(block.text)}</h3>`;
      if (block.kind === "list") {
        return `<ul>${block.items.map((item) => `<li>${inlineHtml(item)}</li>`).join("")}</ul>`;
      }
      return `<p>${inlineHtml(block.text)}</p>`;
    })
    .join("");
}
