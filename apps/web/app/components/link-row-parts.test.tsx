import { parseLinkUrl } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FaviconImage, LINK_ROW_CLASSES, LinkRowBody } from "./link-row-parts";

/**
 * The shared link row (D-161): a known network is a monogram, the display name
 * and the username; a generic site is the same-origin favicon and the host; an
 * unparseable value is the raw text. No external image URL ever reaches the
 * markup.
 */

describe("LinkRowBody", () => {
  it("shows a monogram, display name and @username without a favicon for known networks", () => {
    const url = "https://github.com/aoba";
    const markup = renderToStaticMarkup(<LinkRowBody info={parseLinkUrl(url)} rawUrl={url} />);
    expect(markup).toContain(">GH</span>");
    expect(markup).toContain("GitHub");
    expect(markup).toContain("@aoba");
    expect(markup).toContain('href="https://github.com/aoba"');
    expect(markup).not.toContain("<img");
  });

  it("shows the host and a same-origin favicon without an external src for generic sites", () => {
    const url = "https://www.Example.co.jp/careers?x=1";
    const markup = renderToStaticMarkup(<LinkRowBody info={parseLinkUrl(url)} rawUrl={url} />);
    expect(markup).toContain('src="/api/favicon?domain=example.co.jp"');
    expect(markup).toContain(">example.co.jp</span>");
    expect(markup).toContain('rel="noreferrer"');
    expect(markup).not.toContain('src="https://');
  });

  it("keeps link rows flex with a coarse pointer target (D-212)", () => {
    const url = "https://www.example.co.jp/careers";
    const markup = renderToStaticMarkup(<LinkRowBody info={parseLinkUrl(url)} rawUrl={url} />);
    const anchor = /<a[^>]*>/.exec(markup)?.[0] ?? "";
    expect(anchor).toMatch(/class="[^"]*\binline-link\b/);
    expect(anchor).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(anchor).toMatch(/class="[^"]*\bflex\b/);
    expect(anchor).not.toMatch(/class="[^"]*\binline-flex\b/);
  });

  it("renders only raw text without links or images for invalid input", () => {
    const markup = renderToStaticMarkup(<LinkRowBody info={null} rawUrl="not a url" />);
    expect(markup).toBe(
      '<span class="wrap-anywhere font-semibold text-body text-fg">not a url</span>',
    );
  });
});

describe("FaviconImage", () => {
  it("uses only same-origin /api/favicon with an encoded host", () => {
    const markup = renderToStaticMarkup(<FaviconImage host="xn--wgv71a.example" />);
    expect(markup).toContain('src="/api/favicon?domain=xn--wgv71a.example"');
    expect(markup).toContain('loading="lazy"');
    expect(markup).toContain('aria-hidden="true"');
    expect(renderToStaticMarkup(<FaviconImage host="a&b" />)).toContain("domain=a%26b");
  });
});

describe("LINK_ROW_CLASSES", () => {
  it("uses a wrapping flex row with the trailing action aligned by ml-auto", () => {
    expect(LINK_ROW_CLASSES).toBe("flex flex-wrap items-center gap-2.5");
  });
});
