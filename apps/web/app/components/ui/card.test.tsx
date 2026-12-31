import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Card, CardHeader, CardMeta, CardTitle } from "./card";

/** Card surface: radius-card, token border, 20/24px padding. */
describe("Card", () => {
  it("renders the surface with md padding (20px) by default", () => {
    const markup = renderToStaticMarkup(<Card>Body</Card>);
    expect(markup).toContain("rounded-card");
    expect(markup).toContain("bg-surface");
    expect(markup).toContain("border-border");
    expect(markup).toContain("p-5");
  });

  it("padding=lg renders 24px", () => {
    const markup = renderToStaticMarkup(<Card padding="lg">Body</Card>);
    expect(markup).toContain("p-6");
    expect(markup).not.toContain("p-5");
  });

  it("composes header, §10 title step and faint meta", () => {
    const markup = renderToStaticMarkup(
      <Card>
        <CardHeader>
          <CardTitle>Senior backend engineer</CardTitle>
          <CardMeta>J-102</CardMeta>
        </CardHeader>
      </Card>,
    );
    expect(markup).toContain("text-title");
    expect(markup).toContain("Senior backend engineer");
    expect(markup).toContain("text-fg-faint");
    expect(markup).toContain("J-102");
  });
});

/**
 * The title's heading level: a card directly under the page's h1 is a
 * section, so the default is h2; `as` steps it for a nested card or lifts an
 * entrance card's only heading to h1. The level never changes the §10 size.
 */
describe("CardTitle heading level", () => {
  it("defaults to h2", () => {
    const markup = renderToStaticMarkup(<CardTitle>Heading</CardTitle>);
    expect(markup).toBe('<h2 class="m-0 font-bold text-fg text-title">Heading</h2>');
  });

  it("as=h1 / as=h4 change the element and keep the same classes; the h1 alone is the face's landing (tabindex=-1, no ring)", () => {
    const h1 = renderToStaticMarkup(<CardTitle as="h1">Entrance</CardTitle>);
    const h4 = renderToStaticMarkup(<CardTitle as="h4">Nested</CardTitle>);
    expect(h1).toBe(
      '<h1 tabindex="-1" class="m-0 font-bold text-fg text-title outline-none">Entrance</h1>',
    );
    expect(h4).toBe('<h4 class="m-0 font-bold text-fg text-title">Nested</h4>');
  });

  it("still merges className on any level", () => {
    const markup = renderToStaticMarkup(
      <CardTitle as="h3" className="text-meta">
        Aside
      </CardTitle>,
    );
    expect(markup).toContain("<h3 ");
    expect(markup).toContain("text-meta");
  });
});
