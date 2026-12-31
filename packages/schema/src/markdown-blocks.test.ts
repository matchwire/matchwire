import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  escapeHtmlText,
  type MarkdownBlock,
  parseMarkdownBlocks,
  renderMarkdownBlocksHtml,
} from "./markdown-blocks";

describe("parseMarkdownBlocks — the three block forms", () => {
  it("heading, list (split by a blank line), paragraph; empty input parses to nothing", () => {
    expect(parseMarkdownBlocks("### Heading\n- One\n- Two\n\n- Three\nPlain text")).toEqual([
      { kind: "heading", text: "Heading" },
      { kind: "list", items: ["One", "Two"] },
      { kind: "list", items: ["Three"] },
      { kind: "paragraph", text: "Plain text" },
    ] satisfies MarkdownBlock[]);
    expect(parseMarkdownBlocks("")).toEqual([]);
    expect(parseMarkdownBlocks("\n\n")).toEqual([]);
  });

  it("other syntax (##, links, *em*, `code`) stays a literal paragraph", () => {
    expect(parseMarkdownBlocks("## Heading\n[Link](https://example.com)")).toEqual([
      { kind: "paragraph", text: "## Heading" },
      { kind: "paragraph", text: "[Link](https://example.com)" },
    ]);
  });
});

describe("renderMarkdownBlocksHtml — the crawler's description", () => {
  it("writes <h3>, <ul><li> and <p> with <strong> inline, no attributes", () => {
    expect(
      renderMarkdownBlocksHtml("### Job details\nA small **team**\n- **Important** points\n- Two"),
    ).toBe(
      "<h3>Job details</h3><p>A small <strong>team</strong></p><ul><li><strong>Important</strong> points</li><li>Two</li></ul>",
    );
    expect(renderMarkdownBlocksHtml("")).toBe("");
  });

  it("a <script> in the body is text: escaped, never a tag", () => {
    const html = renderMarkdownBlocksHtml("<script>alert(1)</script>");
    expect(html).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
  });

  it("an attribute injection cannot open an attribute: quotes and angle brackets are entities", () => {
    const html = renderMarkdownBlocksHtml(`x" onmouseover="alert('1')`);
    expect(html).toBe("<p>x&quot; onmouseover=&quot;alert(&#39;1&#39;)</p>");
  });

  it("a </script> terminator inside the body never reaches the output as a terminator", () => {
    const html = renderMarkdownBlocksHtml("- One\nBody</script><img src=x onerror=alert(1)>");
    expect(html).not.toContain("</script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
  });

  it("escapes exactly the five characters and only those", () => {
    expect(escapeHtmlText(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    expect(escapeHtmlText("日本語 and ASCII / - _")).toBe("日本語 and ASCII / - _");
  });

  it("property: the only tags in the output are the four the grammar can produce, and the text survives escaped", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        const html = renderMarkdownBlocksHtml(text);
        const tags = [...html.matchAll(/<\/?([a-z0-9]+)/g)].map((match) => match[1]);
        expect(tags.every((tag) => ["h3", "ul", "li", "p", "strong"].includes(tag as string))).toBe(
          true,
        );
        // Whatever the body said, no raw markup character leaks between the tags.
        const between = html.replace(/<\/?(h3|ul|li|p|strong)>/g, "");
        expect(between).not.toMatch(/[<>"']/);
        // The block structure is the parser's, one to one.
        const blocks = parseMarkdownBlocks(text);
        expect((html.match(/<p>/g) ?? []).length).toBe(
          blocks.filter((block) => block.kind === "paragraph").length,
        );
        expect((html.match(/<h3>/g) ?? []).length).toBe(
          blocks.filter((block) => block.kind === "heading").length,
        );
        expect((html.match(/<ul>/g) ?? []).length).toBe(
          blocks.filter((block) => block.kind === "list").length,
        );
      }),
    );
  });
});
