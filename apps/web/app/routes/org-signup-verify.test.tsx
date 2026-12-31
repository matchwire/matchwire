import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { textsAboveForm } from "../testing/markup-tree";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { Route as OrgSignupVerifyRoute } from "./+types/org-signup-verify";
import OrgSignupVerify from "./org-signup-verify";

/**
 * /org/signup/verify completion surface, DB-free: the form asks for the
 * password (and its confirmation) alone — no consent box on either arm, in
 * any deployment. Creation asks for no legal consent (ADR-0201); the
 * consent face `/org/legal-notice` stands on the first gated GET instead.
 */

const PENDING = { companyName: "Verification Ltd.", email: "founder@example.com" };

function renderVerify(pending: typeof PENDING | null = PENDING): string {
  const loaderData = { metaTitle: "Confirm", pending };
  const Stub = createRoutesStub([
    {
      path: "/org/signup/verify",
      Component: () => (
        <OrgSignupVerify {...({ loaderData } as unknown as OrgSignupVerifyRoute.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/signup/verify?token=tok"]} />
    </I18nextProvider>,
  );
}

describe("organization self-service completion without a consent checkbox", () => {
  it("shows only password and confirmation without consent or document links", () => {
    const markup = renderVerify();
    expect(markup).not.toContain("legal-consent");
    expect(markup).not.toContain('name="legalConsent"');
    expect(markup).toContain('data-testid="org-signup-verify-password"');
    expect(markup).toContain('data-testid="org-signup-verify-password-confirm"');
    expect(markup).toContain('data-testid="org-signup-verify-submit"');
  });

  it("shows only refusal and next steps without consent when the pending request cannot be resolved", () => {
    const markup = renderVerify(null);
    expect(markup).not.toContain("legal-consent");
    expect(markup).toContain('data-testid="org-signup-verify-invalid"');
    expect(markup).not.toContain('data-testid="org-signup-verify-password"');
  });
});

describe("registration completion heading, company, email, fields and button", () => {
  it("keeps company and email values, password input and submit button without a subtitle", () => {
    const markup = renderVerify();
    expect(markup).not.toContain("組織と管理者アカウントが作成されます");
    // Nor in other words. Goes in the pull request that supersedes D-184.
    expect(
      textsAboveForm(markup),
      "the sentence under the heading of an entrance page is retired (D-184)",
    ).toEqual(["登録の完了", "会社名", PENDING.companyName, "メールアドレス", PENDING.email]);
    expect(markup).toContain('data-testid="org-signup-verify-company"');
    expect(markup).toContain(PENDING.companyName);
    expect(markup).toContain(PENDING.email);
    expect(markup).toContain('data-testid="org-signup-verify-password"');
    expect(markup).toContain('data-testid="org-signup-verify-submit"');
  });
});

describe("44×44 coarse targets for both invalid-link actions", () => {
  it.each(["org-signup-verify-to-signin", "org-signup-verify-to-signup"])(
    "applies STANDALONE_LINK_CLASSES to %s",
    (testId) => {
      expect(classesByTestId(renderVerify(null), testId)).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX]),
      );
    },
  );
});
