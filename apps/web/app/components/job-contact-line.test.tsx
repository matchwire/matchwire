import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { JobContactLine, telHref } from "./job-contact-line";

const render = (contact: Parameters<typeof JobContactLine>[0]["contact"]) =>
  renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <JobContactLine contact={contact} testId="line" />
    </I18nextProvider>,
  );

describe("JobContactLine", () => {
  it("phone → tel: link, email → mailto: link, note trailing on the list separator", () => {
    const markup = render({
      phone: "03-1234-5678",
      email: "hr@example.com",
      note: "Direct recruiting contact",
    });
    expect(markup).toContain('href="tel:03-1234-5678"');
    expect(markup).toContain('data-testid="line-phone"');
    expect(markup).toContain('href="mailto:hr@example.com"');
    expect(markup).toContain('data-testid="line-email"');
    expect(markup).toContain('・<span data-testid="line-note">Direct recruiting contact</span>');
  });

  it("the tel: and mailto: links wear the standalone link's coarse hit box as inline-flex boxes (D-212)", () => {
    const markup = render({ phone: "03-1234-5678", email: "hr@example.com" });
    for (const id of ["line-phone", "line-email"]) {
      const anchor = new RegExp(`<a[^>]*data-testid="${id}"[^>]*>`).exec(markup)?.[0] ?? "";
      expect(anchor).toMatch(/class="[^"]*\binline-link\b/);
      expect(anchor).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      expect(anchor).toMatch(/class="[^"]*\binline-flex\b/);
    }
  });

  it("the tel: and mailto: links keep a box 24px high on a fine pointer, so two stacked lines each reach 24×24 (WCAG 2.5.8)", () => {
    const markup = render({ phone: "03-1234-5678", email: "hr@example.com" });
    for (const id of ["line-phone", "line-email"]) {
      const anchor = new RegExp(`<a[^>]*data-testid="${id}"[^>]*>`).exec(markup)?.[0] ?? "";
      expect(anchor).toMatch(/class="[^"]*\bmin-h-6\b/);
    }
  });

  it("the tel: and mailto: links are never wider than their line and break anywhere inside the same link", () => {
    const markup = render({ phone: "03-1234-5678", email: "hr@example.com" });
    for (const id of ["line-phone", "line-email"]) {
      const anchor = new RegExp(`<a[^>]*data-testid="${id}"[^>]*>`).exec(markup)?.[0] ?? "";
      expect(anchor).toMatch(/class="[^"]*\bmax-w-full\b/);
      expect(anchor).toMatch(/class="[^"]*\bwrap-anywhere\b/);
    }
  });

  it("a single channel draws no separator and no note span", () => {
    const markup = render({ email: "hr@example.com" });
    expect(markup).not.toContain("・");
    expect(markup).not.toContain('data-testid="line-phone"');
    expect(markup).not.toContain('data-testid="line-note"');
  });

  it("telHref drops whitespace and parentheses, keeps + and hyphens, and the display keeps the notation", () => {
    expect(telHref("+81 3 1234 5678")).toBe("tel:+81312345678");
    expect(telHref("(03) 1234-5678")).toBe("tel:031234-5678");
    const markup = render({ phone: "(03) 1234-5678" });
    expect(markup).toContain(">(03) 1234-5678</a>");
  });
});
