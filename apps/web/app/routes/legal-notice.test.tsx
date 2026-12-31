import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import type { LegalRevisionViewData } from "../auth/legal-revision-route.server";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import { classesByTestId, QUIET_EXIT_BOX } from "../testing/tag-classes";
import type { Route as CandidateRoute } from "./+types/legal-notice";
import type { Route as StaffRoute } from "./+types/org-legal-notice";
import LegalNotice from "./legal-notice";
import OrgLegalNotice from "./org-legal-notice";

const VIEW: LegalRevisionViewData = {
  metaTitle: "Agreement required — matchwire",
  name: "Minato",
  email: "minato@example.invalid",
  mode: "consent",
  firstConsent: true,
  documents: [{ kind: "terms", url: "https://matchwire.ai/legal/terms", version: "2026-09-01" }],
  effectiveDates: [],
  summary: null,
};

function render(face: "candidate" | "staff", actionData?: Record<string, unknown>): string {
  const Stub = createRoutesStub([
    {
      path: "/legal-notice",
      Component: () =>
        face === "candidate" ? (
          <LegalNotice
            {...({
              loaderData: { ...VIEW, jobContinuation: null },
              actionData,
            } as unknown as CandidateRoute.ComponentProps)}
          />
        ) : (
          <OrgLegalNotice
            {...({ loaderData: VIEW, actionData } as unknown as StaffRoute.ComponentProps)}
          />
        ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/legal-notice"]} />
    </I18nextProvider>,
  );
}

for (const face of ["candidate", "staff"] as const) {
  describe(`${face === "candidate" ? "/legal-notice" : "/org/legal-notice"}: an accept cut off before the verdict`, () => {
    it("draws the card's send-failed seat, not the refusal seats", () => {
      const markup = render(face, { transportFailed: true });
      expect(markup).toContain('data-testid="send-failed"');
      expect(markup).toContain(jaCommon.error.sendFailed);
      expect(markup).not.toContain('-revised"');
      expect(markup).not.toContain('-error"');
    });

    it("a settled answer draws no such seat", () => {
      expect(render(face)).not.toContain('data-testid="send-failed"');
      const refused = render(face, {
        error: "The documents were revised while this page was open.",
        cause: "revised",
      });
      expect(refused).toContain('-revised"');
      expect(refused).not.toContain('data-testid="send-failed"');
    });
  });
}

describe("the two faces' sign-out is the quiet exit on its own coarse hit box (D-273)", () => {
  for (const [face, testId, action] of [
    ["candidate", "legal-notice-signout", "/signout"],
    ["staff", "org-legal-notice-signout", "/org/signout"],
  ] as const) {
    it(`${testId} keeps its face, its form and its submit`, () => {
      const markup = render(face);
      const classes = classesByTestId(markup, testId);
      for (const token of QUIET_EXIT_BOX) expect(classes).toContain(token);
      expect(classes).not.toContain("inline-link");
      expect(markup).toContain(`action="${action}"`);
      expect(markup).toMatch(new RegExp(`<button type="submit"[^>]*data-testid="${testId}"`));
    });
  }
});
