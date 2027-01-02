import { CORE_EMPLOYER_OAUTH_SCOPES, CORE_EVALUATOR_SEAT_OAUTH_SCOPES } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { consentScopeLabel } from "../auth/consent-scope-label";
import { summarizeGrant } from "../auth/consent-summary";
import type { Seat } from "../auth/oauth-permissions";
import { classesWithin, elementByTestId } from "../components/auth/markup.test-helper";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/org-oauth-consent";
import OrgOAuthConsent from "./org-oauth-consent";

const FULL_GRANT = [...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"];

function render(
  overrides: Partial<Record<string, unknown>> = {},
  actionData?: Record<string, unknown>,
): string {
  const i18n = jaTestInstance();
  const seat = ((overrides.seat as string | undefined) ?? "full") as Exclude<Seat, "candidate">;
  const scopes = (overrides.scopes as string[] | undefined) ?? FULL_GRANT;
  const added = (overrides.addedScopeLabels as Record<string, string> | undefined) ?? {};
  const loaderData = {
    metaTitle: "Authorize connection — matchwire",
    clientName: "Codex",
    organizationName: "Example Corp",
    staffName: "Taro Recruiter",
    staffEmail: "taro@example.com",
    seat,
    scopes,
    // Composed as the loader composes it, from the request and the lines a module added.
    summary: summarizeGrant(
      seat,
      scopes,
      "ja",
      (key) => i18n.t(`auth:${key}`),
      (scope) => consentScopeLabel(scope, added, (key) => key),
    ),
    screen: "shown",
    grant: "client_id=codex&scope=profile%3Aread&sig=signed",
    returnHost: "claude.ai",
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/org/oauth/consent",
      Component: () => (
        <OrgOAuthConsent {...({ loaderData, actionData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub initialEntries={["/org/oauth/consent"]} />
    </I18nextProvider>,
  );
}

const card = (markup: string) => elementByTestId(markup, "org-oauth-consent-card");
const tag = (markup: string, testId: string) =>
  markup.match(new RegExp(`<[a-z0-9]+[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";

describe("the hiring team's consent card is the candidate's card with the organization's words", () => {
  it("reads in the same order: app, account, views, acts, the two buttons, the link to the permission list", () => {
    expect(card(render()).text).toBe(
      [
        "Codexとの接続",
        "claude.ai",
        "Example Corp",
        "採用チーム",
        // The acting staff member beside the organization (ADR-0175 R5).
        "Taro Recruiter",
        "\u00a0· taro@example.com",
        "閲覧",
        "この組織で見られる情報すべて",
        "自分の代わりの操作",
        "候補者に求人を提案し、返信する",
        "選考を進め、資料や評価を依頼する",
        "求人と会社情報を変え、公開する",
        "タレントプールと通知先を変える",
        "キャンセル",
        // Both forms of the approving label are in the document; CSS shows one.
        "閲覧と操作を許可",
        "閲覧のみ許可",
        "権限の一覧",
      ].join(""),
    );
  });

  it("is one form: the title, the account, a hairline, the views, the acts, the buttons, the link", () => {
    const [form, ...rest] = card(render()).children;
    expect(rest).toEqual([]);
    expect(form?.tag).toBe("form");
    expect(form?.classes).toContain("group/consent");
    const parts = (form?.children ?? []).filter((child) => child.tag !== "input");
    expect(parts.map((child) => child.tag)).toEqual([
      "h1",
      "div",
      "hr",
      "div",
      "section",
      "div",
      "p",
    ]);
  });

  it("names which face authorizes: the organization, the realm chip, the staff member and their address", () => {
    const markup = render();
    expect(elementByTestId(markup, "org-oauth-consent-account-name").text).toBe("Example Corp");
    expect(elementByTestId(markup, "org-oauth-consent-account").text).toBe(
      "Example Corp採用チームTaro Recruiter\u00a0· taro@example.com",
    );
  });

  it("shows the host an approval returns to, and none when no host was derivable", () => {
    expect(elementByTestId(render(), "org-oauth-consent-host").text).toBe("claude.ai");
    expect(render({ returnHost: null })).not.toContain('data-testid="org-oauth-consent-host"');
  });

  it("titles an unknown app without a name", () => {
    expect(card(render({ clientName: null })).text.startsWith("アプリとの接続claude.ai")).toBe(
      true,
    );
  });

  it("never prints a permission's identifier", () => {
    const markup = render().replaceAll(/<input[^>]*>/g, "");
    for (const scope of FULL_GRANT) expect(markup, scope).not.toContain(scope);
  });

  it("is the same at every width: no class of it waits for a wider screen", () => {
    const classes = classesWithin(card(render()));
    expect(classes.length).toBeGreaterThan(20);
    expect(classes.filter((token) => /^(sm|md|lg|xl|2xl):/.test(token))).toEqual([]);
  });

  it("draws no lead sentence: that is the evaluator seat's", () => {
    expect(render()).not.toContain('data-testid="org-oauth-consent-lead"');
  });
});

describe("what the app views and does for the hiring team", () => {
  it("names the areas and the line of each permission for a partial request", () => {
    const markup = render({ scopes: ["posting:read", "posting:write", "pipeline:read"] });
    expect(elementByTestId(markup, "org-oauth-consent-views").text).toBe(
      "閲覧求人と会社情報、選考",
    );
    const [, list] = elementByTestId(markup, "org-oauth-consent-acts").children;
    expect(list?.children.map((child) => [child.tag, child.text])).toEqual([
      ["li", "求人を作成し、公開や停止をする"],
    ]);
    expect(markup).not.toContain(">posting:write<");
  });

  it("stands the switch before its name, named act and on, and the name is its label", () => {
    const markup = render();
    const [row, list] = elementByTestId(markup, "org-oauth-consent-acts").children;
    expect(row?.children.map((child) => child.tag)).toEqual(["label", "h2"]);
    expect(row?.children[1]?.children.map((child) => child.tag)).toEqual(["label"]);
    const input = tag(markup, "org-oauth-consent-act");
    for (const part of ['type="checkbox"', 'role="switch"', 'name="act"', 'checked=""']) {
      expect(input, part).toContain(part);
    }
    const id = input.match(/\sid="([^"]+)"/)?.[1];
    expect(markup).toContain(
      `<label for="${id}" class="cursor-pointer">自分の代わりの操作</label>`,
    );
    expect(list?.classes).toEqual(
      expect.arrayContaining([
        "list-disc",
        "text-fg-faint",
        "group-has-[[data-consent-act]:checked]/consent:text-fg",
      ]),
    );
    expect(markup.match(/type="(checkbox|radio)"/g)).toHaveLength(1);
  });

  it("draws the switch off when the decision this screen answers left the acts out", () => {
    expect(
      tag(render({}, { error: "x", declined: "shown" }), "org-oauth-consent-act"),
    ).not.toContain("checked");
    expect(tag(render({}, { error: "x", declined: "another" }), "org-oauth-consent-act")).toContain(
      'checked=""',
    );
  });

  it("both forms of the approving label are in the document, and the switch picks one by CSS", () => {
    const forms = elementByTestId(render(), "org-oauth-consent-approve").children[0]?.children;
    expect(forms?.map((child) => [child.text, child.classes])).toEqual([
      ["閲覧と操作を許可", ["hidden", "group-has-[[data-consent-act]:checked]/consent:inline"]],
      ["閲覧のみ許可", ["group-has-[[data-consent-act]:checked]/consent:hidden"]],
    ]);
  });

  it.each([
    [["posting:read", "staff:read", "offline_access"], "views"],
    [["posting:write", "offline_access"], "acts"],
  ])("offers no switch for %j and draws only the %s", (scopes, part) => {
    const markup = render({ scopes });
    expect(markup).not.toContain('name="act"');
    expect(elementByTestId(markup, "org-oauth-consent-approve").text).toBe("接続を許可");
    expect(markup).toContain(`data-testid="org-oauth-consent-${part}"`);
    expect(markup).not.toContain(
      `data-testid="org-oauth-consent-${part === "views" ? "acts" : "views"}"`,
    );
  });

  it("a request that names neither a view nor an act draws the decision alone, with no list to open", () => {
    const markup = render({ scopes: ["openid", "offline_access", "posting_write"] });
    for (const part of ["views", "acts", "act", "scopes-toggle"]) {
      expect(markup, part).not.toContain(`data-testid="org-oauth-consent-${part}"`);
    }
    expect(elementByTestId(markup, "org-oauth-consent-approve").text).toBe("接続を許可");
    expect(elementByTestId(markup, "org-oauth-consent-deny").text).toBe("キャンセル");
  });

  it("names a permission a loaded module added by the line the loader handed over", () => {
    const markup = render({
      scopes: ["posting:read", "test_ee:read", "test_ee:write", "offline_access"],
      addedScopeLabels: {
        "test_ee:read": "test-ee scope, employer (ja)",
        "test_ee:write": "test-ee write, employer (ja)",
        "test_other:read": "never granted",
      },
    });
    expect(elementByTestId(markup, "org-oauth-consent-views").text).toBe(
      "閲覧求人と会社情報、test-ee scope, employer (ja)",
    );
    expect(elementByTestId(markup, "org-oauth-consent-act-test_ee_write").text).toBe(
      "test-ee write, employer (ja)",
    );
    expect(markup).not.toContain("never granted");
    expect(markup).not.toContain(">test_ee:read<");
  });
});

describe("the hiring team's decision", () => {
  it("posts through one form: the signed request and the screen once, both buttons carry _action, and no seat field", () => {
    const markup = render();
    expect(card(markup).children.map((child) => child.tag)).toEqual(["form"]);
    expect(markup.match(/name="oauth_query"/g)).toHaveLength(1);
    expect(markup).toContain('name="screen" value="shown"');
    expect(markup).not.toMatch(/<input[^>]*name="_action"/);
    expect(markup).not.toContain('name="consent_seat"');
    for (const [testId, value] of [
      ["org-oauth-consent-approve", "accept"],
      ["org-oauth-consent-deny", "deny"],
    ] as const) {
      const button = tag(markup, testId);
      expect(button).toContain('type="submit"');
      expect(button).toContain('name="_action"');
      expect(button).toContain(`value="${value}"`);
    }
    const toggle = tag(markup, "org-oauth-consent-scopes-toggle");
    expect(toggle).toContain('type="button"');
    expect(toggle).not.toContain("name=");
  });

  it("the row wraps and keeps its gap; deny stands before approve, and no width decides the stacking", () => {
    const markup = render();
    const classesAt = (start: number) =>
      (markup.slice(start, markup.indexOf(">", start)).match(/class="([^"]*)"/)?.[1] ?? "").split(
        " ",
      );
    const deny = markup.lastIndexOf(
      "<button",
      markup.indexOf('data-testid="org-oauth-consent-deny"'),
    );
    const approve = markup.lastIndexOf(
      "<button",
      markup.indexOf('data-testid="org-oauth-consent-approve"'),
    );
    const row = markup.lastIndexOf("<div", deny);
    // The row is the buttons' parent: nothing but the deny button sits between them.
    expect(markup.slice(row, approve).match(/<(div|button)/g)).toEqual(["<div", "<button"]);
    expect(deny).toBeLessThan(approve);
    const rowClasses = classesAt(row);
    for (const token of ["flex", "flex-wrap", "gap-2.5"]) {
      expect(rowClasses, token).toContain(token);
    }
    expect(rowClasses.filter((token) => /flex-col|-reverse|order-|:/.test(token))).toEqual([]);
    expect(classesAt(deny)).toEqual(expect.arrayContaining(["grow", "justify-center"]));
    expect(classesAt(approve)).toEqual(
      expect.arrayContaining(["grow-3", "basis-40", "justify-center"]),
    );
  });

  it("a failed decision speaks in the card's error Banner, with both buttons still there", () => {
    const markup = render({}, { error: "接続を許可できませんでした。" });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("接続を許可できませんでした。");
    expect(markup.indexOf("<hr")).toBeLessThan(markup.indexOf('role="alert"'));
    expect(markup).toContain('data-testid="org-oauth-consent-approve"');
    expect(markup).toContain('data-testid="org-oauth-consent-deny"');
  });
});

describe("the consent card, as a person in the evaluator seat reads it", () => {
  // What the loader hands the evaluator's form: the seat, and only the
  // permissions an approval would grant.
  const SEAT = [...CORE_EVALUATOR_SEAT_OAUTH_SCOPES, "offline_access"];
  const evaluator = (overrides: Partial<Record<string, unknown>> = {}) =>
    render({ seat: "evaluator", scopes: SEAT, ...overrides });

  it("is the same card with one sentence about the seat, and what the seat views and does in the seat's words", () => {
    expect(card(evaluator()).text).toBe(
      [
        "Codexとの接続",
        "claude.ai",
        "Example Corp",
        "採用チーム",
        "Taro Recruiter",
        "\u00a0· taro@example.com",
        "Codexが求める以下の権限は、Example Corpであなたに依頼された評価に限られます。",
        "閲覧",
        "依頼された評価と候補者の情報",
        "自分の代わりの操作",
        "担当の候補者の評価とコメントを保存する",
        "評価のために経歴書をリクエストする",
        "キャンセル",
        "閲覧と操作を許可",
        "閲覧のみ許可",
        "権限の一覧",
      ].join(""),
    );
  });

  it("stands the sentence between the account and the hairline", () => {
    const [form] = card(evaluator()).children;
    const parts = (form?.children ?? []).filter((child) => child.tag !== "input");
    expect(parts.map((child) => child.tag)).toEqual([
      "h1",
      "div",
      "p",
      "hr",
      "div",
      "section",
      "div",
      "p",
    ]);
  });

  it("the sentence names no app when the app is unknown", () => {
    expect(elementByTestId(evaluator({ clientName: null }), "org-oauth-consent-lead").text).toBe(
      "以下の権限は、Example Corpであなたに依頼された評価に限られます。",
    );
  });

  it("draws none of the hiring team's lines", () => {
    const markup = evaluator();
    for (const line of [
      "この組織で見られる情報すべて",
      "選考を進め、資料や評価を依頼する",
      "評価を保存し、依頼する",
      "候補者に資料の共有を依頼する",
    ]) {
      expect(markup, line).not.toContain(line);
    }
  });

  it("a seat that was asked for its view alone has no switch", () => {
    const markup = evaluator({ scopes: ["evaluation:read", "offline_access"] });
    expect(markup).not.toContain('name="act"');
    expect(markup).not.toContain('data-testid="org-oauth-consent-acts"');
    expect(elementByTestId(markup, "org-oauth-consent-approve").text).toBe("接続を許可");
  });

  it("posts which form was drawn beside the grant", () => {
    expect(evaluator()).toContain('<input type="hidden" name="consent_seat" value="evaluator"/>');
  });

  describe("when the seat can use none of the request", () => {
    it.each([[["offline_access"]], [[]]])(
      "says so and offers only the button that declines, for %j",
      (scopes) => {
        const markup = evaluator({ scopes });
        expect(card(markup).text).toBe(
          [
            "Codexとの接続",
            "claude.ai",
            "Example Corp",
            "採用チーム",
            "Taro Recruiter",
            "\u00a0· taro@example.com",
            "依頼された評価に使える権限がありません。この接続は許可されません。",
            "接続を断る",
          ].join(""),
        );
        const [form] = card(markup).children;
        const parts = (form?.children ?? []).filter((child) => child.tag !== "input");
        // Title, account, the sentence, the hairline and the row with one button.
        expect(parts.map((child) => child.tag)).toEqual(["h1", "div", "p", "hr", "div"]);
        expect(parts.at(-1)?.children.map((child) => child.tag)).toEqual(["button"]);
        const deny = tag(markup, "org-oauth-consent-deny");
        expect(deny).toContain('name="_action"');
        expect(deny).toContain('value="deny"');
        expect(markup).not.toContain('value="accept"');
        for (const part of ["approve", "views", "acts", "act", "scopes-toggle"]) {
          expect(markup, part).not.toContain(`data-testid="org-oauth-consent-${part}"`);
        }
      },
    );

    it("still posts the seat beside the refusal", () => {
      expect(evaluator({ scopes: ["offline_access"] })).toContain(
        '<input type="hidden" name="consent_seat" value="evaluator"/>',
      );
    });
  });
});
