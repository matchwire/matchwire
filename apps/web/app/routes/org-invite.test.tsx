import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { attr, elements, textsAboveForm } from "../testing/markup-tree";
import type { Route as OrgInviteRoute } from "./+types/org-invite";
import OrgInvite from "./org-invite";

/**
 * /org/invite?token= acceptance surface, DB-free (D-213, D-214): a resolved token
 * shows the seat it opens (organization, role, address) above the display
 * name and password fields — no consent box, in any deployment (ADR-0201;
 * the consent face `/org/legal-notice` stands on the first gated GET) — and
 * an unresolved token shows one stable refusal with a sign-in link and no
 * form at all.
 */

const INVITATION = {
  organizationName: "Aoba Instruments Ltd.",
  email: "invitee@example.com",
  role: "evaluator" as const,
};

const INVALID_MESSAGE =
  "この招待リンクは無効です。期限切れか、既に使用されている可能性があります。招待した管理者に再発行を依頼してください。";

/** Render the page at its URL, the token in the query (D-232). */
function renderOrgInvite(invitation: typeof INVITATION | null = INVITATION): string {
  const loaderData = { invitation, metaTitle: "Invitation" };
  const Stub = createRoutesStub([
    {
      path: "/org/invite",
      Component: () => (
        <OrgInvite {...({ loaderData } as unknown as OrgInviteRoute.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/invite?token=tok"]} />
    </I18nextProvider>,
  );
}

describe("posting back to the opened URL", () => {
  it("posts to the original URL including its token query", () => {
    // The route's Form names no action, so the router resolves it to the
    // current location: the token the GET read is the token the POST reads.
    expect(renderOrgInvite(INVITATION)).toContain('action="/org/invite?token=tok"');
  });
});

describe("invitation acceptance without a consent checkbox", () => {
  it("requests only display name and password without consent or document links", () => {
    const markup = renderOrgInvite();
    expect(markup).not.toContain("legal-consent");
    expect(markup).not.toContain('name="legalConsent"');
    expect(markup).toContain('data-testid="org-invite-name"');
    expect(markup).toContain('data-testid="org-invite-password"');
    expect(markup).toContain('data-testid="org-invite-submit"');
  });
});

describe("staff account creation heading, facts, fields and button only", () => {
  it("names the page as staff account creation", () => {
    expect(renderOrgInvite()).toContain("スタッフアカウントの作成");
  });

  it("lists the organization, localized role and recipient email in a description list", () => {
    const markup = renderOrgInvite();
    expect(markup).toContain('data-testid="org-invite-context-org"');
    expect(markup).toContain(INVITATION.organizationName);
    expect(markup).toContain('data-testid="org-invite-context-role"');
    expect(markup).toContain("評価者");
    expect(markup).toContain('data-testid="org-invite-context-email"');
    expect(markup).toContain(INVITATION.email);
    expect(markup).not.toContain('data-testid="org-invite-invalid"');
    // Nor in other words. Goes in the pull request that supersedes D-184.
    expect(
      textsAboveForm(markup),
      "the sentence under the heading of an entrance page is retired (D-184)",
    ).toEqual([
      "スタッフアカウントの作成",
      ...["組織", INVITATION.organizationName, "ロール", "評価者"],
      ...["メールアドレス", INVITATION.email],
    ]);
  });
});

describe("guidance on opening invalid invitation links", () => {
  it("shows the page heading, stable refusal banner and sign-in link without inputs or submission", () => {
    const markup = renderOrgInvite(null);
    expect(markup).toContain("<h1");
    expect(markup).toContain("招待リンクが無効です");
    expect(markup).toContain('data-testid="org-invite-invalid"');
    expect(markup).toContain(INVALID_MESSAGE);
    expect(markup).toContain('data-testid="org-invite-to-signin"');
    expect(markup).toContain('href="/org/signin"');
    expect(markup).toContain("アカウントをお持ちの方 — ログイン");
    expect(markup).not.toContain("スタッフアカウントの作成");
    expect(markup).not.toContain('data-testid="org-invite-name"');
    expect(markup).not.toContain('data-testid="org-invite-password"');
    expect(markup).not.toContain('data-testid="org-invite-submit"');
    // The route's own Form posts to the route URL (the locale switcher's hidden form stays).
    expect(markup).not.toContain('action="/org/invite');
    // Nor a form under another name. Goes in the pull request that supersedes D-213.
    const heading = elements(parseFragment(markup)).find(({ tagName }) => tagName === "h1");
    expect(
      elements(heading?.parentNode ?? undefined)
        .filter(({ tagName }) => ["a", "button", "form", "input"].includes(tagName))
        .map((hand) => attr(hand, "data-testid") ?? hand.tagName),
      "the form on an invalid invitation is retired (D-213)",
    ).toEqual(["org-invite-to-signin"]);
  });
});

describe("blocking empty submissions with field messages instead of browser validation (D-216)", () => {
  it("uses noValidate without native required on name and password while retaining password minlength", () => {
    const markup = renderOrgInvite();
    // The route's own form (the locale switcher's hidden form comes first).
    const at = markup.indexOf('data-testid="org-invite-name"');
    const form = markup.slice(markup.lastIndexOf("<form", at), markup.indexOf("</form>", at));
    expect(form).toContain('noValidate=""');
    const name = /<input [^>]*data-testid="org-invite-name"[^>]*>/.exec(form)?.[0] ?? "";
    const password = /<input [^>]*data-testid="org-invite-password"[^>]*>/.exec(form)?.[0] ?? "";
    expect(name).not.toContain("required");
    expect(password).not.toContain("required");
    expect(password).toContain('minLength="8"');
    expect(markup).not.toContain('data-testid="org-invite-name-error"');
    expect(markup).not.toContain('data-testid="org-invite-password-error"');
  });
});
