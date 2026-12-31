import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Button } from "./button";
import { EmptyState } from "./empty-state";

/** EmptyState pairs an absence explanation with a next action. */
describe("EmptyState", () => {
  it("renders title, description and the action slot", () => {
    const markup = renderToStaticMarkup(
      <EmptyState
        title="No saved searches yet"
        description="Save common filters to see new candidates."
        action={<Button variant="solid">Create a search</Button>}
      />,
    );
    expect(markup).toContain("No saved searches yet");
    expect(markup).toContain("Save common filters to see new candidates.");
    expect(markup).toContain("Create a search");
    expect(markup).toContain("border-dashed");
    expect(markup).toContain('<div class="mt-2">');
  });

  it("a null action renders no action slot at all (AC1: no empty mt-2 div)", () => {
    const markup = renderToStaticMarkup(
      // empty-action-none: AC1 fixture verifies omission itself
      <EmptyState title="No matches" action={null} />,
    );
    expect(markup).toContain("No matches");
    expect(markup).not.toContain("<button");
    expect(markup).not.toContain("mt-2");
  });

  it("passes data-testid through to the root element", () => {
    const markup = renderToStaticMarkup(
      // empty-action-none: test ID forwarding fixture
      <EmptyState title="No matches" action={null} data-testid="list-empty" />,
    );
    expect(markup).toMatch(/<div class="[^"]*border-dashed[^"]*" data-testid="list-empty"/);
  });

  it("visual slot renders aria-hidden above the title; omitting it renders nothing", () => {
    const withVisual = renderToStaticMarkup(
      <EmptyState
        title="No matches"
        visual={<svg data-testid="glyph" aria-label="ignored" role="img" />}
        // empty-action-none: visual slot fixture
        action={null}
      />,
    );
    // The wrapper hides the whole slot from assistive tech: the glyph is
    // decoration and the copy stays the canon.
    expect(withVisual).toMatch(/<div aria-hidden="true"[^>]*>.*glyph.*<\/div><p/);

    const without = renderToStaticMarkup(
      // empty-action-none: omitted visual fixture
      <EmptyState title="No matches" action={null} />,
    );
    expect(without).not.toContain("aria-hidden");
  });
});
