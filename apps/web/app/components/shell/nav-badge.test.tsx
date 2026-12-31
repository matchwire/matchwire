import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { NavBadge } from "./nav-badge";

// Render with the Japanese catalog used by copy assertions.
const render = (node: ReactElement) =>
  renderToStaticMarkup(<I18nextProvider i18n={jaTestInstance()}>{node}</I18nextProvider>);

/**
 * Badges render only for positive counts, cap visible copy at 99+, keep a
 * neutral `ink-tint`/`fg-muted` treatment, and expose the uncapped count in an
 * sr-only sentence that the enclosing link's name picks up. The badge is a
 * plain span: no role, no name of its own, no live region (D-250). Undefined
 * counts render nothing.
 */
describe("NavBadge", () => {
  it("renders the neutral tone, a hidden digit and the sr-only count sentence for a positive count", () => {
    const markup = render(<NavBadge count={3} />);
    expect(markup).toContain("bg-ink-tint");
    expect(markup).toContain("text-fg-muted");
    expect(markup).not.toContain("text-fg-faint");
    expect(markup).toContain('<span aria-hidden="true">3</span>');
    expect(markup).toContain('<span class="sr-only">未処理3件</span>');
    // The link's name is the item label followed by the sentence, so the
    // sentence carries no item name of its own and the badge is no live region.
    expect(markup).not.toContain("role=");
    expect(markup).not.toContain("aria-label=");
    expect(markup).not.toContain("aria-live=");
  });

  it("caps the DISPLAY at 99+ while the sr-only sentence keeps the real count", () => {
    const markup = render(<NavBadge count={120} />);
    expect(markup).toContain('<span aria-hidden="true">99+</span>');
    expect(markup).toContain('<span class="sr-only">未処理120件</span>');
  });

  it("renders nothing for undefined or zero", () => {
    expect(render(<NavBadge />)).toBe("");
    expect(render(<NavBadge count={0} />)).toBe("");
  });
});
