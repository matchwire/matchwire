import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { enTestInstance } from "../i18n/test-instance";
import type { Route as OrgSigninRoute } from "./+types/org-signin";
import type { Route as ResetRoute } from "./+types/reset-password";
import type { Route as SigninRoute } from "./+types/signin";
import OrgSignIn from "./org-signin";
import ResetPassword from "./reset-password";
import SignIn from "./signin";

/**
 * Candidate and staff authentication surfaces render only English under the
 * English locale. Catalog completeness is checked separately; this suite pins
 * the actual rendered faces. Japanese rendering has its own route tests.
 */

// Match the same Japanese Unicode ranges as the catalog validation script.
const JAPANESE = /[々぀-ヿ㐀-䶿一-鿿]/;

function renderEn(element: React.ReactElement, path: string): string {
  const Stub = createRoutesStub([{ path, Component: () => element }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={enTestInstance()}>
      <Stub initialEntries={[path]} />
    </I18nextProvider>,
  );
}

const signinData = {
  metaTitle: "Log in — matchwire",
  google: false,
  facebook: false,
  linkedin: false,
  line: false,
  magicLink: true,
  legalDocuments: [],
};

describe("auth faces render single-language in en", () => {
  it("/signin (candidate) — English only", () => {
    const markup = renderEn(
      <SignIn {...({ loaderData: signinData } as unknown as SigninRoute.ComponentProps)} />,
      "/signin",
    );
    expect(markup).toContain("Log in");
    expect(markup).not.toMatch(JAPANESE);
  });

  it("/signin?mode=signup (candidate) — English only", () => {
    const Stub = createRoutesStub([
      {
        path: "/signin",
        Component: () => (
          <SignIn {...({ loaderData: signinData } as unknown as SigninRoute.ComponentProps)} />
        ),
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={enTestInstance()}>
        <Stub initialEntries={["/signin?mode=signup"]} />
      </I18nextProvider>,
    );
    expect(markup).toContain("Create your agent");
    expect(markup).not.toMatch(JAPANESE);
  });

  it("/reset-password (candidate) — both modes English only", () => {
    const request = renderEn(
      <ResetPassword
        {...({
          loaderData: { token: null, metaTitle: "Reset password — matchwire" },
        } as unknown as ResetRoute.ComponentProps)}
      />,
      "/reset-password",
    );
    expect(request).not.toMatch(JAPANESE);

    const withToken = renderEn(
      <ResetPassword
        {...({
          loaderData: { token: "tok", metaTitle: "Reset password — matchwire" },
        } as unknown as ResetRoute.ComponentProps)}
      />,
      "/reset-password",
    );
    expect(withToken).not.toMatch(JAPANESE);
  });

  it("/org/signin (staff) — English only", () => {
    const markup = renderEn(
      <OrgSignIn {...({} as unknown as OrgSigninRoute.ComponentProps)} />,
      "/org/signin",
    );
    expect(markup).toContain("Hiring-team log-in");
    expect(markup).not.toMatch(JAPANESE);
  });
});
