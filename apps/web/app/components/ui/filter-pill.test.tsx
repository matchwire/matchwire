import { describe, expect, it } from "vitest";
import { FilterPill } from "./filter-pill";
import { renderJa } from "./i18n.test-helper";

describe("FilterPill", () => {
  it("renders the wire-tint pill without a remove button by default", () => {
    const markup = renderJa(<FilterPill>Location: Tokyo</FilterPill>);
    expect(markup).toContain("bg-wire-tint");
    expect(markup).toContain("Location: Tokyo");
    expect(markup).not.toContain("<button");
  });

  it("renders the labeled remove button when onRemove is present", () => {
    const markup = renderJa(<FilterPill onRemove={() => undefined}>Location: Tokyo</FilterPill>);
    expect(markup).toContain("<button");
    // The accessible name includes the visible word “Remove” (WCAG 2.5.3, D-234).
    expect(markup).toContain('aria-label="この条件を外す"');
    expect(markup).toContain("<svg");
    expect(markup).toMatch(/<\/svg>外す<\/button>/);
  });

  it("the × is the shared ChipRemoveButton in the pill's wire colour: coarse hit box, 16px-high fine box with the word (D-209, D-234, AC2)", () => {
    const markup = renderJa(<FilterPill onRemove={() => undefined}>Location: Tokyo</FilterPill>);
    const button = markup.slice(markup.indexOf("<button"), markup.indexOf("</button>"));
    expect(button).toContain("coarse-hit-target");
    expect(button).toContain(" h-4 ");
    expect(button).not.toContain("size-4");
    expect(button).toContain("text-wire-text");
    expect(button).toContain("hover:bg-wire-tint-strong");
    expect(button).not.toContain("hover:bg-border-soft");
    expect(markup).toContain("pr-1");
  });
});
