import { describe, expect, it } from "vitest";
import { CloseButton } from "./close-button";
import { renderEn, renderJa } from "./i18n.test-helper";

/**
 * The close control's contract: the visible word IS the name (no
 * `aria-label`), the ghost `sm` Button is the box (so `.coarse-hit-height`
 * rides along), and the consumer's testid and colour pass through.
 */
describe("CloseButton", () => {
  it("uses only the word Close as the accessible name beside the cross in a Button (D-237)", () => {
    const markup = renderJa(<CloseButton data-testid="sg-close" className="text-fg-muted" />);
    const button = markup.match(/<button[^>]*>.*<\/button>/s)?.[0] ?? "";
    expect(button).toMatch(/閉じる<\/button>$/);
    expect(button).toContain("<svg");
    expect(button).not.toContain("aria-label");
    expect(button).toContain('data-testid="sg-close"');
    expect(button).toContain('type="button"');
    for (const cls of ["coarse-hit-height", "border-transparent", "text-fg-muted", "shrink-0"]) {
      expect(button).toContain(cls);
    }
    // The consumer's colour wins over the ghost variant's `text-fg`.
    const classes = button.match(/class="([^"]*)"/)?.[1]?.split(" ") ?? [];
    expect(classes).not.toContain("text-fg");
    expect(classes).toContain("text-fg-muted");
  });

  it("speaks the catalogue's word in en", () => {
    expect(renderEn(<CloseButton />)).toMatch(/Close<\/button>$/);
  });
});
