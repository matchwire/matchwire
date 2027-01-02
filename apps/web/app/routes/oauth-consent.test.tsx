import { CORE_CANDIDATE_OAUTH_SCOPES } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { consentScopeLabel } from "../auth/consent-scope-label";
import { summarizeGrant } from "../auth/consent-summary";
import {
  classesWithin,
  elementByTestId,
  type MarkupElement,
} from "../components/auth/markup.test-helper";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import type { Route } from "./+types/oauth-consent";
import OAuthConsent from "./oauth-consent";

const FULL_GRANT = [...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"];

function render(
  overrides: Partial<Record<string, unknown>> = {},
  actionData?: Record<string, unknown>,
): string {
  const i18n = jaTestInstance();
  const scopes = (overrides.scopes as string[] | undefined) ?? FULL_GRANT;
  const added = (overrides.addedScopeLabels as Record<string, string> | undefined) ?? {};
  const loaderData = {
    metaTitle: "Authorize connection — matchwire",
    clientName: "Codex",
    scopes,
    // Composed as the loader composes it, from the request and the lines a module added.
    summary: summarizeGrant(
      "candidate",
      scopes,
      "ja",
      (key) => i18n.t(`auth:${key}`),
      (scope) => consentScopeLabel(scope, added, (key) => key),
    ),
    screen: "shown",
    grant: "client_id=codex&scope=profile%3Aread&sig=signed",
    returnHost: "claude.ai",
    account: { name: "Hana Verify", email: "hana@example.com" },
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/oauth-consent",
      Component: () => (
        <OAuthConsent {...({ loaderData, actionData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub initialEntries={["/oauth-consent"]} />
    </I18nextProvider>,
  );
}

const card = (markup: string) => elementByTestId(markup, "oauth-consent-card");
const tag = (markup: string, testId: string) =>
  markup.match(new RegExp(`<[a-z0-9]+[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";

describe("the consent card says which app and which account, what the app views and what it does, and nothing else", () => {
  it("reads in that order, down to the two buttons and the link to the permission list", () => {
    expect(card(render()).text).toBe(
      [
        "Codexとの接続",
        "claude.ai",
        "Hana Verify",
        "候補者",
        "hana@example.com",
        "閲覧",
        "求人と、自分の情報すべて",
        "自分の代わりの操作",
        "求人に応募し、提案や合意に答える",
        "企業に返信し、日程や辞退を伝える",
        "資料や氏名・連絡先を企業に共有する",
        "プロフィールと設定を変える",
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
    const markup = render();
    const order = [
      'data-testid="oauth-consent-host"',
      'data-testid="oauth-consent-account"',
      "<hr",
      'data-testid="oauth-consent-views"',
      'data-testid="oauth-consent-acts"',
      'data-testid="oauth-consent-deny"',
      'data-testid="oauth-consent-approve"',
      'data-testid="oauth-consent-scopes-toggle"',
    ].map((marker) => markup.indexOf(marker));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("names the app in the title with the host an approval returns to beside it", () => {
    const markup = render();
    expect(markup.match(/<h1[^>]*>(.*?)<\/h1>/)?.[1]).toContain("Codexとの接続");
    expect(elementByTestId(markup, "oauth-consent-host").text).toBe("claude.ai");
  });

  it("draws no host when none was derivable, and a title without a name for an unknown app", () => {
    const markup = render({ returnHost: null, clientName: null });
    expect(markup).not.toContain('data-testid="oauth-consent-host"');
    expect(card(markup).text.startsWith("アプリとの接続Hana Verify")).toBe(true);
  });

  it("shows the account by its name, the candidate chip and the address", () => {
    expect(elementByTestId(render(), "oauth-consent-account").text).toBe(
      "Hana Verify候補者hana@example.com",
    );
    expect(elementByTestId(render(), "oauth-consent-account-name").text).toBe("Hana Verify");
  });

  it("shows the address once, as the name, when the profile has no name", () => {
    const markup = render({ account: { name: null, email: "hana@example.com" } });
    expect(elementByTestId(markup, "oauth-consent-account").text).toBe("hana@example.com候補者");
  });

  it("never prints a permission's identifier", () => {
    const markup = render().replaceAll(/<input[^>]*>/g, "");
    for (const scope of FULL_GRANT) expect(markup, scope).not.toContain(scope);
  });
});

describe("what the app views", () => {
  it("is one row: the word and one phrase for the whole request", () => {
    const views = elementByTestId(render(), "oauth-consent-views");
    expect(views.children.map((child) => [child.tag, child.text])).toEqual([
      ["h2", "閲覧"],
      ["p", "求人と、自分の情報すべて"],
    ]);
  });

  it("names the areas of a partial request", () => {
    const markup = render({ scopes: ["search:read", "material:read", "material:write"] });
    expect(elementByTestId(markup, "oauth-consent-views").text).toBe("閲覧求人、資料");
  });

  it("is not drawn for a request that reads nothing", () => {
    const markup = render({ scopes: ["profile:write", "offline_access"] });
    expect(markup).not.toContain('data-testid="oauth-consent-views"');
    expect(markup).toContain('data-testid="oauth-consent-acts"');
  });
});

describe("what the app does in the person's place", () => {
  const MIXED = ["profile:read", "profile:write", "offline_access"];

  it("stands the switch before its name, and the name is the switch's label", () => {
    const markup = render();
    const [row, list, ...rest] = elementByTestId(markup, "oauth-consent-acts").children;
    expect(rest).toEqual([]);
    const [target, name, ...more] = row?.children ?? [];
    expect(more).toEqual([]);
    // The switch's own target first, then the heading that names it.
    expect(target?.tag).toBe("label");
    expect(tag(markup, "oauth-consent-act-target")).not.toBe("");
    expect(name?.tag).toBe("h2");
    expect(name?.text).toBe("自分の代わりの操作");
    expect(name?.children.map((child) => child.tag)).toEqual(["label"]);
    const input = tag(markup, "oauth-consent-act");
    const id = input.match(/\sid="([^"]+)"/)?.[1];
    expect(id).toBeTruthy();
    expect(markup).toContain(
      `<label for="${id}" class="cursor-pointer">自分の代わりの操作</label>`,
    );
    expect(list?.tag).toBe("ul");
  });

  it("the switch is a field of the form named act, starts on, and the act lines describe it", () => {
    const markup = render();
    const input = tag(markup, "oauth-consent-act");
    expect(input).toContain('type="checkbox"');
    expect(input).toContain('role="switch"');
    expect(input).toContain('name="act"');
    expect(input).toContain('checked=""');
    expect(input).toContain('data-consent-act=""');
    const heading = input.match(/aria-labelledby="([^"]+)"/)?.[1];
    const lines = input.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(markup).toContain(`<h2 id="${heading}"`);
    expect(markup).toContain(`<ul id="${lines}"`);
    // The one field a person can change: the screen has no other checkbox or radio.
    expect(markup.match(/type="(checkbox|radio)"/g)).toHaveLength(1);
  });

  it("draws the switch off when the decision this screen answers left the acts out", () => {
    expect(tag(render({}, { error: "x", declined: "shown" }), "oauth-consent-act")).not.toContain(
      "checked",
    );
    // A failed decision of another screen, or one that kept the acts, changes nothing.
    for (const actionData of [
      { error: "x", declined: "another" },
      { error: "x", declined: null },
    ]) {
      expect(tag(render({}, actionData), "oauth-consent-act")).toContain('checked=""');
    }
  });

  it("lists the acts as marked lines under the name: four kinds for the whole request", () => {
    const markup = render();
    const list = elementByTestId(markup, "oauth-consent-acts").children[1];
    expect(list?.children.map((child) => [child.tag, child.text])).toEqual([
      ["li", "求人に応募し、提案や合意に答える"],
      ["li", "企業に返信し、日程や辞退を伝える"],
      ["li", "資料や氏名・連絡先を企業に共有する"],
      ["li", "プロフィールと設定を変える"],
    ]);
    for (const token of ["list-disc", "ps-5", "flex-col", "gap-1", "marker:text-fg-faint"]) {
      expect(list?.classes, token).toContain(token);
    }
    for (const id of ["intent_write", "talk", "material_write", "settings"]) {
      expect(markup).toContain(`data-testid="oauth-consent-act-${id}"`);
    }
  });

  it("falls back to the line of each permission for a partial request", () => {
    const markup = render({ scopes: ["conversation:read", "conversation:write", "profile:write"] });
    expect(elementByTestId(markup, "oauth-consent-acts").children[1]?.text).toBe(
      "企業とのチャットで返信するプロフィールを編集する",
    );
  });

  it.each([
    [["openid"]],
    [["profile:read", "search:read", "offline_access"]],
    [["profile:write", "offline_access"]],
  ])("offers no switch for %j: only a request with views and acts has one", (scopes) => {
    const markup = render({ scopes });
    expect(markup).not.toContain('name="act"');
    expect(markup).not.toContain('type="checkbox"');
    expect(elementByTestId(markup, "oauth-consent-approve").text).toBe("接続を許可");
  });

  it("a request that names neither a view nor an act draws the decision alone, with no list to open", () => {
    const markup = render({ scopes: ["openid", "offline_access", "profile_write"] });
    for (const part of ["views", "acts", "act", "scopes-toggle"]) {
      expect(markup, part).not.toContain(`data-testid="oauth-consent-${part}"`);
    }
    expect(elementByTestId(markup, "oauth-consent-deny").text).toBe("キャンセル");
  });

  it("without the switch the act lines are plain text under a plain heading", () => {
    const markup = render({ scopes: ["profile:write", "offline_access"] });
    const [row, list] = elementByTestId(markup, "oauth-consent-acts").children;
    expect(row?.children.map((child) => child.tag)).toEqual(["h2"]);
    expect(row?.children[0]?.children).toEqual([]);
    expect(list?.classes).toContain("text-fg");
    expect(list?.classes.join(" ")).not.toContain("group-has");
  });

  it("is not drawn for a request that acts on nothing", () => {
    const markup = render({ scopes: ["profile:read", "offline_access"] });
    expect(markup).not.toContain('data-testid="oauth-consent-acts"');
    expect(markup).toContain('data-testid="oauth-consent-views"');
  });

  it("the switch decides the approving label and the face of the act lines by CSS alone", () => {
    const markup = render({ scopes: MIXED });
    // The form is the group; the switch is what the two forms of each text read.
    expect(card(markup).children[0]?.classes).toContain("group/consent");
    const approve = elementByTestId(markup, "oauth-consent-approve");
    const forms = approve.children[0]?.children ?? [];
    expect(forms.map((child: MarkupElement) => [child.text, child.classes])).toEqual([
      ["閲覧と操作を許可", ["hidden", "group-has-[[data-consent-act]:checked]/consent:inline"]],
      ["閲覧のみ許可", ["group-has-[[data-consent-act]:checked]/consent:hidden"]],
    ]);
    const list = elementByTestId(markup, "oauth-consent-acts").children[1];
    expect(list?.classes).toContain("text-fg-faint");
    expect(list?.classes).toContain("group-has-[[data-consent-act]:checked]/consent:text-fg");
  });
});

describe("a permission a loaded module added", () => {
  it("is named among the views by the line the loader handed over, after the core areas", () => {
    const markup = render({
      scopes: ["search:read", "test_ee:read", "offline_access"],
      addedScopeLabels: { "test_ee:read": "test-ee scope, candidate (ja)" },
    });
    expect(elementByTestId(markup, "oauth-consent-views").text).toBe(
      "閲覧求人、test-ee scope, candidate (ja)",
    );
    expect(markup).not.toContain(">test_ee:read<");
  });

  it("is named among the acts when it is a write", () => {
    const markup = render({
      scopes: ["search:read", "test_ee:write"],
      addedScopeLabels: { "test_ee:write": "test-ee write, candidate (ja)" },
    });
    expect(elementByTestId(markup, "oauth-consent-act-test_ee_write").text).toBe(
      "test-ee write, candidate (ja)",
    );
  });

  it("shows as its own string without a line, and a line for a permission not requested draws nothing", () => {
    const markup = render({
      scopes: ["test_ee:read"],
      addedScopeLabels: { "test_other:read": "never granted" },
    });
    expect(elementByTestId(markup, "oauth-consent-views").text).toBe("閲覧Test_ee:read");
    expect(markup).not.toContain("never granted");
  });
});

describe("the decision", () => {
  it("posts through one form: the signed request and the screen once, and both buttons carry _action", () => {
    const markup = render();
    expect(card(markup).children.map((child) => child.tag)).toEqual(["form"]);
    expect(markup.match(/name="oauth_query"/g)).toHaveLength(1);
    expect(markup).toContain('name="screen" value="shown"');
    expect(markup).not.toMatch(/<input[^>]*name="_action"/);
    const approve = tag(markup, "oauth-consent-approve");
    const deny = tag(markup, "oauth-consent-deny");
    expect(approve).toContain('type="submit"');
    expect(approve).toContain('name="_action"');
    expect(approve).toContain('value="accept"');
    expect(deny).toContain('type="submit"');
    expect(deny).toContain('name="_action"');
    expect(deny).toContain('value="deny"');
  });

  it("the link to the permission list is no submitter", () => {
    const toggle = tag(render(), "oauth-consent-scopes-toggle");
    expect(toggle.startsWith("<button")).toBe(true);
    expect(toggle).toContain('type="button"');
    expect(toggle).not.toContain("name=");
  });

  it("the row wraps and keeps its gap; deny stands before approve, and no width decides the stacking", () => {
    const markup = render();
    const classesAt = (start: number) =>
      (markup.slice(start, markup.indexOf(">", start)).match(/class="([^"]*)"/)?.[1] ?? "").split(
        " ",
      );
    const deny = markup.lastIndexOf("<button", markup.indexOf('data-testid="oauth-consent-deny"'));
    const approve = markup.lastIndexOf(
      "<button",
      markup.indexOf('data-testid="oauth-consent-approve"'),
    );
    const row = markup.lastIndexOf("<div", deny);
    // The row is the buttons' parent: nothing but the deny button sits between them.
    expect(markup.slice(row, approve).match(/<(div|button)/g)).toEqual(["<div", "<button"]);
    expect(deny).toBeLessThan(approve);
    const rowClasses = classesAt(row);
    for (const token of ["flex", "flex-wrap", "gap-2.5"])
      expect(rowClasses, token).toContain(token);
    // The stacked order is the order of the document, at every width.
    expect(rowClasses.filter((token) => /flex-col|-reverse|order-|:/.test(token))).toEqual([]);
    expect(classesAt(deny)).toEqual(expect.arrayContaining(["grow", "justify-center"]));
    expect(classesAt(approve)).toEqual(
      expect.arrayContaining(["grow-3", "basis-40", "justify-center"]),
    );
    for (const button of [deny, approve]) {
      expect(
        classesAt(button).filter((token) => /(^|:)-?(min-w-|max-w-|order-|w-)/.test(token)),
      ).toEqual([]);
    }
  });

  it("the card is the same at every width: no class of it waits for a wider screen", () => {
    const classes = classesWithin(card(render()));
    expect(classes.length).toBeGreaterThan(20);
    expect(classes.filter((token) => /^(sm|md|lg|xl|2xl):/.test(token))).toEqual([]);
  });
});

describe("a decision cut off before the verdict (D-248)", () => {
  it("says so in the card's own error Banner, under the hairline, with the decision buttons still there", () => {
    const markup = render({}, { transportFailed: true });
    expect(markup).toContain(jaCommon.error.sendFailed);
    expect(markup).toContain('role="alert"');
    expect(markup.indexOf("<hr")).toBeLessThan(markup.indexOf('role="alert"'));
    expect(markup.indexOf('role="alert"')).toBeLessThan(
      markup.indexOf('data-testid="oauth-consent-views"'),
    );
    // The face stays: the two decisions are still the retry.
    expect(markup).toContain('data-testid="oauth-consent-approve"');
    expect(markup).toContain('data-testid="oauth-consent-deny"');
  });

  it("a settled answer draws nothing of it", () => {
    expect(render()).not.toContain(jaCommon.error.sendFailed);
  });
});
