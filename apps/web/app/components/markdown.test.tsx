import { parseMarkdownBlocks } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown";

/**
 * Only level-three headings, unordered-list items, and strong emphasis render
 * as Markdown. All other syntax remains literal text.
 */

describe("Markdown supports only three formatting conventions", () => {
  it("renders triple-hash headings as h3", () => {
    const markup = renderToStaticMarkup(<Markdown text="### About us" />);
    expect(markup).toContain("<h3");
    expect(markup).toContain("About us</h3>");
    expect(markup).not.toContain("###");
  });

  it("renders dash lists as ul and li and separates them at blank lines", () => {
    const markup = renderToStaticMarkup(<Markdown text={"- One\n- Two\n\n- Three"} />);
    expect(markup.match(/<ul/g)).toHaveLength(2);
    expect(markup.match(/<li>/g)).toHaveLength(3);
    expect(markup).toContain("<li>One</li>");
  });

  it("renders double-asterisk emphasis as strong in text and lists", () => {
    const markup = renderToStaticMarkup(
      <Markdown text={"A small **team**\n- **Important** points"} />,
    );
    expect(markup).toContain("<strong>team</strong>");
    expect(markup).toContain("<strong>Important</strong>");
  });

  it("keeps other syntax such as double hashes, links, single asterisks and inline code literal", () => {
    const markup = renderToStaticMarkup(
      <Markdown text={"## Heading\n[Link](https://example.com)\n*em* and `code`"} />,
    );
    expect(markup).toContain("## Heading");
    expect(markup).not.toContain("<h2");
    expect(markup).toContain("[Link](https://example.com)");
    expect(markup).not.toContain("<a ");
    expect(markup).toContain("*em* and `code`");
    expect(markup).not.toContain("<em");
    expect(markup).not.toContain("<code");
  });

  it("renders plain lines as paragraphs and empty text without blocks", () => {
    expect(renderToStaticMarkup(<Markdown text="Plain text" />)).toContain("<p");
    expect(parseMarkdownBlocks("")).toEqual([]);
    expect(parseMarkdownBlocks("\n\n")).toEqual([]);
  });
});
