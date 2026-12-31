// @vitest-environment jsdom
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import type { ClaimTrustBadge } from "../../verification.server";
import { VerificationBadge } from "./verification-badge";

const withJa = (node: ReactElement) => (
  <I18nextProvider i18n={jaTestInstance()}>{node}</I18nextProvider>
);

// Render with the Japanese catalog used by copy assertions.
const render = (node: ReactElement) => renderToStaticMarkup(withJa(node));

/**
 * VerificationBadge uses canonical verification labels. A verified claim that
 * carries its method and date is a button that opens the two when pressed
 * (D-327; the press itself is read in `explain-chip.test.tsx`), with no
 * `title` attribute, and every badge uses the wire-outline treatment.
 */
describe("VerificationBadge", () => {
  it("renders verified status with method and date as a closed outlined button", () => {
    const badge: ClaimTrustBadge = {
      label: "verified",
      method: "issuer_authoritative",
      verifiedAt: "2026-07-01T09:00:00.000Z",
    };
    const markup = render(<VerificationBadge badge={badge} testId="detail-trust-work-0" />);
    expect(markup).toMatch(/^<button type="button"/u);
    expect(markup).toContain("検証済み");
    expect(markup).not.toContain("title=");
    expect(markup).not.toContain("tabindex");
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('data-state="closed"');
    expect(markup).toContain('data-testid="detail-trust-work-0"');
    expect(markup).toContain("coarse-hit-target");
    // The face inside the button is the same outlined pill a plain badge is.
    expect(markup).toMatch(
      /<span class="[^"]*\bborder-wire\b[^"]*\btext-wire-text\b[^"]*">検証済み<\/span><\/button>$/u,
    );
    // Closed: the method and date are not drawn.
    expect(markup).not.toContain("社内HR突合");
  });

  it("renders the review-required status as a plain span without a tab stop", () => {
    const markup = render(<VerificationBadge badge={{ label: "disputed" }} />);
    expect(markup).toContain("要確認");
    expect(markup).not.toContain("title=");
    expect(markup).not.toContain("tabindex");
    expect(markup).not.toContain("data-state");
  });

  it("keeps provenance codes verbatim", () => {
    expect(render(<VerificationBadge badge={{ label: "self_reported" }} />)).toContain("自己申告");
    expect(render(<VerificationBadge badge={{ label: "observed" }} />)).toContain("observed");
  });
});
