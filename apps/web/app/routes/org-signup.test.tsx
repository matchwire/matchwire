import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { parentOfTestId, texts, textsAboveForm } from "../testing/markup-tree";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { Route as OrgSignupRoute } from "./+types/org-signup";
import OrgSignup from "./org-signup";

/**
 * /org/signup registration surface, DB-free: the heading is followed by the
 * form alone — no explanatory sentence under the heading and no hint under
 * the email field, the same shape as the candidate registration form
 * (`docs/design/decisions.md` D-184).
 */

function renderOrgSignup(): string {
  const loaderData = { metaTitle: "Sign up" };
  const Stub = createRoutesStub([
    {
      path: "/org/signup",
      Component: () => (
        <OrgSignup {...({ loaderData } as unknown as OrgSignupRoute.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/signup"]} />
    </I18nextProvider>,
  );
}

describe("organization registration heading, fields and button only", () => {
  it("shows three fields and submit without a subtitle or email helper", () => {
    const markup = renderOrgSignup();
    expect(markup).not.toContain("会社名・氏名・メールアドレスを入力してください");
    expect(markup).not.toContain("確認リンクの送信先です");
    expect(markup).toContain("組織の新規登録");
    expect(markup).toContain('data-testid="org-signup-company"');
    expect(markup).toContain('data-testid="org-signup-founder"');
    expect(markup).toContain('data-testid="org-signup-email"');
    expect(markup).toContain('data-testid="org-signup-submit"');
    // Nor in other words. Goes in the pull request that supersedes D-184.
    expect(
      textsAboveForm(markup),
      "the sentence under the heading of an entrance page is retired (D-184)",
    ).toEqual(["組織の新規登録"]);
    const label = parentOfTestId(parseFragment(markup), "org-signup-email");
    expect(
      texts(label?.parentNode ?? undefined),
      "the note under the email field of an entrance page is retired (D-184)",
    ).toEqual(["メールアドレス", "必須"]);
  });
});

describe("44×44 coarse target for org-signup-to-signin", () => {
  it("uses STANDALONE_LINK_CLASSES and preserves /org/signin", () => {
    const markup = renderOrgSignup();
    expect(classesByTestId(markup, "org-signup-to-signin")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX]),
    );
    expect(markup).toContain('href="/org/signin"');
  });
});
