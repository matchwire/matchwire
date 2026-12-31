import {
  orgSigninIdentifyRecoveryPoint,
  orgSigninPasskeyRefusalPoint,
  orgSigninSsoErrorHintPoint,
} from "@matchwire/edition";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { textsAboveForm } from "../testing/markup-tree";
import { BOX_ONLY_CLASSES, classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { Route as OrgSigninRoute } from "./+types/org-signin";
import OrgSignIn, { PasskeyFailureBanner } from "./org-signin";

const tables = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return tables.components;
  },
}));

/** The fake component at a point: a paragraph naming the point and what it was handed. */
function fakeAt(pointId: string): void {
  tables.components = {
    [pointId]: (props: Record<string, unknown>) => (
      <p data-testid="test-ee-fragment" data-point={pointId} data-props={JSON.stringify(props)} />
    ),
  };
}

afterEach(() => {
  tables.components = {};
});

function renderOrgSignIn(
  loaderData: {
    readonly ssoError: boolean;
    readonly selfSignupEnabled: boolean;
  },
  search = "",
  actionData?: unknown,
): string {
  const data = { metaTitle: "Log in", ...loaderData };
  const Stub = createRoutesStub([
    {
      path: "/org/signin",
      Component: () => (
        <OrgSignIn
          {...({ loaderData: data, actionData } as unknown as OrgSigninRoute.ComponentProps)}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/org/signin${search}`]} />
    </I18nextProvider>,
  );
}

const IDENTIFY = { ssoError: false, selfSignupEnabled: false };

describe("staff identification heading, field, button and final link only", () => {
  it("keeps the heading and candidate sign-in link without a subtitle", () => {
    const markup = renderOrgSignIn(IDENTIFY);
    expect(markup).not.toContain("候補者アカウントとは別");
    expect(markup).toContain("採用チームのログイン");
    expect(markup).toContain('data-testid="org-signin-email"');
    expect(markup).toContain('data-testid="org-signin-to-candidate"');
    expect(markup).toContain("候補者のログインへ");
    // Nor in other words. Goes in the pull request that supersedes D-184.
    expect(
      textsAboveForm(markup),
      "the sentence under the heading of an entrance page is retired (D-184)",
    ).toEqual(["採用チームのログイン"]);
  });
});

/** The point the fake component was rendered at and the props it was handed, read from `markup`; `null` without one. */
function fragmentIn(markup: string): { point: string; props: unknown } | null {
  const match = /data-point="([^"]+)" data-props="([^"]*)"/.exec(markup);
  if (match === null) return null;
  const decode = (text: string) => text.replaceAll("&quot;", '"');
  return { point: match[1] ?? "", props: JSON.parse(decode(match[2] ?? "")) };
}

describe("org-signin.identify-recovery extension point", () => {
  it("ends the identification form at Continue with an empty registry", () => {
    const markup = renderOrgSignIn(IDENTIFY);
    expect(markup).not.toContain("test-ee-fragment");
    expect(markup).not.toContain("org-signin-sso-skip");
    expect(markup).not.toContain("identify-password");
    // The form closes right after the "continue" button's wrapper.
    expect(markup).toMatch(/data-testid="org-signin-continue"[\s\S]*?<\/button><\/div><\/form>/);
  });

  it("renders the injected component after Continue inside the form with busy state", () => {
    fakeAt(orgSigninIdentifyRecoveryPoint.id);
    const markup = renderOrgSignIn(IDENTIFY);
    expect(markup).toMatch(
      /data-testid="org-signin-continue"[\s\S]*?<\/button><\/div><p data-testid="test-ee-fragment"[\s\S]*?<\/p><\/form>/,
    );
    expect(fragmentIn(markup)).toEqual({
      point: "org-signin.identify-recovery",
      props: { busy: false },
    });
  });
});

describe("org-signin.sso-error-hint extension point", () => {
  it("renders nothing without a banner and only the message with an empty registry", () => {
    fakeAt(orgSigninSsoErrorHintPoint.id);
    expect(renderOrgSignIn(IDENTIFY)).not.toContain("test-ee-fragment");
    tables.components = {};
    const markup = renderOrgSignIn({ ...IDENTIFY, ssoError: true });
    expect(markup).toContain('data-testid="org-signin-sso-error"');
    expect(markup).toContain("SSOログインに失敗しました。もう一度お試しください。");
    expect(markup).not.toContain("test-ee-fragment");
    expect(markup).not.toContain("org-signin-sso-error-recovery");
  });

  it("renders the injected component after the banner text without props", () => {
    fakeAt(orgSigninSsoErrorHintPoint.id);
    const markup = renderOrgSignIn({ ...IDENTIFY, ssoError: true });
    expect(markup).toMatch(
      /data-testid="org-signin-sso-error"[\s\S]*?SSOログインに失敗しました。もう一度お試しください。<p data-testid="test-ee-fragment"/,
    );
    expect(fragmentIn(markup)).toEqual({ point: "org-signin.sso-error-hint", props: {} });
  });
});

describe("org-signin.passkey-refusal extension point", () => {
  const render = (code: string | null) =>
    renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <PasskeyFailureBanner failure={{ sentence: "Passkey sign-in failed.", code }} />
      </I18nextProvider>,
    );

  it("shows only one message with an empty registry regardless of error code", () => {
    for (const code of [null, "some_code"]) {
      const markup = render(code);
      expect(markup).toContain('data-testid="org-signin-passkey-error"');
      expect(markup).toContain("Passkey sign-in failed.");
      expect(markup).not.toContain("test-ee-fragment");
    }
  });

  it("provides the original failure code to the injected component after the message and omits it without a code", () => {
    fakeAt(orgSigninPasskeyRefusalPoint.id);
    const markup = render("test_ee_gate_refused");
    expect(markup).toMatch(/Passkey sign-in failed.<p data-testid="test-ee-fragment"/);
    expect(fragmentIn(markup)).toEqual({
      point: "org-signin.passkey-refusal",
      props: { code: "test_ee_gate_refused" },
    });
    expect(render(null)).not.toContain("test-ee-fragment");
  });
});

describe("fallback when sign-in fails immediately after account creation", () => {
  it("prompts for sign-in above identification after creation with ?accepted=1", () => {
    const markup = renderOrgSignIn(IDENTIFY, "?accepted=1");
    expect(markup).toContain('data-testid="org-signin-accepted"');
    expect(markup).toContain("アカウントを作成しました。ログインしてください。");
    expect(markup).toContain('data-testid="org-signin-email"');
  });

  it("omits the banner without accepted", () => {
    expect(renderOrgSignIn(IDENTIFY)).not.toContain('data-testid="org-signin-accepted"');
  });
});

describe("inline validation for empty identification instead of native browser errors (D-216)", () => {
  it("uses noValidate and a visible required badge without native required", () => {
    const markup = renderOrgSignIn(IDENTIFY);
    // The route's own form (the locale switcher's hidden form comes first).
    const at = markup.indexOf('data-testid="org-signin-email"');
    const form = markup.slice(markup.lastIndexOf("<form", at), markup.indexOf("</form>", at));
    expect(form).toContain('noValidate=""');
    const email = /<input [^>]*data-testid="org-signin-email"[^>]*>/.exec(form)?.[0] ?? "";
    expect(email).toContain('type="email"');
    expect(email).not.toContain("required");
    expect(email).not.toContain("aria-required");
    expect(form).toContain("必須");
    expect(markup).not.toContain('data-testid="org-signin-email-error"');
  });
});

describe("44×44 coarse pointer targets for standalone staff sign-in links only", () => {
  it("applies STANDALONE_LINK_CLASSES to org-signin-to-signup (AC1)", () => {
    const markup = renderOrgSignIn({ ssoError: false, selfSignupEnabled: true });
    expect(classesByTestId(markup, "org-signin-to-signup")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX]),
    );
  });

  it("retains muted styling on the larger org-signin-change-email target (AC2)", () => {
    const markup = renderOrgSignIn(IDENTIFY, "", { step: "password", email: "staff@example.com" });
    const classes = classesByTestId(markup, "org-signin-change-email");
    expect(classes).toEqual(
      expect.arrayContaining(["coarse-hit-target", "inline-flex", "text-fg-muted", "underline"]),
    );
    expect(classes).not.toContain("inline-link");
  });

  it("keeps org-signin-to-candidate inline after its sentence (AC4)", () => {
    const classes = classesByTestId(renderOrgSignIn(IDENTIFY), "org-signin-to-candidate");
    expect(classes).toBeDefined();
    for (const boxClass of BOX_ONLY_CLASSES) expect(classes).not.toContain(boxClass);
  });
});
