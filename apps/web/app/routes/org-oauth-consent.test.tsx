import { CORE_EMPLOYER_OAUTH_SCOPES } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import {
  STAFF_CONSENT_FALLBACK_GROUP_ID,
  STAFF_CONSENT_GROUPS,
} from "../auth/staff-consent-groups";
import { elementByTestId } from "../components/auth/consent-group-row.test-helper";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/org-oauth-consent";
import OrgOAuthConsent from "./org-oauth-consent";

const FULL_GRANT = [...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"];

function render(overrides: Partial<Record<string, unknown>> = {}): string {
  const loaderData = {
    metaTitle: "Authorize connection — matchwire",
    clientName: "Codex",
    organizationName: "Example Corp",
    staffName: "Taro Recruiter",
    staffEmail: "taro@example.com",
    seat: "full",
    scopes: FULL_GRANT,
    addedScopeLabels: {},
    screen: "shown",
    grant: "client_id=codex&scope=profile%3Aread&sig=signed",
    returnHost: "claude.ai",
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/org/oauth/consent",
      Component: () => <OrgOAuthConsent {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/oauth/consent"]} />
    </I18nextProvider>,
  );
}

describe("staff OAuth consent scope labels", () => {
  it("shows the employer-facing meaning instead of raw scope identifiers", () => {
    const markup = render({ scopes: ["posting:write", "pipeline:read", "staff:read"] });
    expect(markup).toContain("求人の作成・更新");
    expect(markup).toContain("選考パイプラインの閲覧");
    expect(markup).toContain("求人の担当者アサインの閲覧");
    expect(markup).not.toContain(">posting:write<");
    expect(markup).not.toContain(">pipeline:read<");
    expect(markup).not.toContain(">staff:read<");
  });
});

describe("staff OAuth consent: a scope a loaded EE module added", () => {
  it("draws it in the fallback group with the line the loader handed over, after the core groups", () => {
    const markup = render({
      scopes: ["posting:write", "test_ee:read", "offline_access"],
      addedScopeLabels: { "test_ee:read": "test-ee scope, employer (ja)" },
    });
    expect(markup).toContain('data-testid="org-oauth-consent-group-other"');
    expect(markup).toContain("その他の権限");
    expect(markup).toContain('data-testid="org-oauth-scope-test_ee_read"');
    expect(markup).toContain("test-ee scope, employer (ja)");
    expect(markup).not.toContain(">test_ee:read<");
    // The core row keeps the catalog's line and its own group.
    expect(markup).toContain("求人の作成・更新");
    expect(markup.indexOf("求人の作成・更新")).toBeLessThan(
      markup.indexOf("test-ee scope, employer (ja)"),
    );
    expect(markup).toContain("すべての権限を見る(3件)");
  });

  it("without a line from the loader the scope shows as its own string, and a line for a scope not granted draws nothing", () => {
    const markup = render({
      scopes: ["test_ee:read"],
      addedScopeLabels: { "test_other:read": "never granted" },
    });
    expect(markup).toContain('data-testid="org-oauth-scope-test_ee_read"');
    expect(markup).toContain(">test_ee:read<");
    expect(markup).not.toContain("never granted");
  });
});

describe("staff OAuth consent has no delegation tier", () => {
  it("draws no delegation section and no delegate checkbox — staff hold no standing delegation (ADR-0109)", () => {
    const markup = render();
    expect(markup).not.toContain('type="checkbox"');
  });
});

describe("staff OAuth consent grouped disclosure", () => {
  it("renders the full 23-scope grant as 22 scope rows across seven groups plus the keepalive line", () => {
    const markup = render();
    for (const scope of CORE_EMPLOYER_OAUTH_SCOPES) {
      expect(markup).toContain(`data-testid="org-oauth-scope-${scope.replaceAll(":", "_")}"`);
    }
    expect(markup).toContain('data-testid="org-oauth-scope-offline_access"');
    for (const group of [
      "postings",
      "matches",
      "messages",
      "pipeline",
      "insights",
      "people",
      "notifications",
    ]) {
      expect(markup).toContain(`data-testid="org-oauth-consent-group-${group}"`);
    }
    // Nothing lands in the fallback bucket on the default grant.
    expect(markup).not.toContain('data-testid="org-oauth-consent-group-other"');
    // The disclosure label counts the grant's actual scope strings (23 —
    // 22 employer scopes + offline_access).
    expect(markup).toContain("すべての権限を見る(23件)");
    // A person's own side of a selection is nothing a staff member can grant.
    expect(markup).not.toContain("org-oauth-scope-application_");
  });

  it("keeps the pre-refresh testid contract", () => {
    const markup = render();
    for (const testId of [
      "org-oauth-consent-lead",
      "org-oauth-consent-approve",
      "org-oauth-consent-deny",
    ] as const) {
      expect(markup).toContain(`data-testid="${testId}"`);
    }
  });

  it("draws only granted groups on a partial grant, with the actual count", () => {
    const markup = render({ scopes: ["posting:read"] });
    expect(markup).toContain('data-testid="org-oauth-consent-group-postings"');
    expect(markup).toContain('data-testid="org-oauth-scope-posting_read"');
    for (const group of [
      "matches",
      "messages",
      "pipeline",
      "insights",
      "people",
      "notifications",
    ]) {
      expect(markup).not.toContain(`data-testid="org-oauth-consent-group-${group}"`);
    }
    // No offline_access in the grant = no keepalive row.
    expect(markup).not.toContain('data-testid="org-oauth-scope-offline_access"');
    expect(markup).toContain("すべての権限を見る(1件)");
  });

  it("draws a glyph inside every group row — GROUP_GLYPHS is keyed by group id, so a drifted key would empty the icon slot without a type error", () => {
    const markup = render({ scopes: ["openid", ...FULL_GRANT] });
    for (const id of [
      ...STAFF_CONSENT_GROUPS.map((group) => group.id),
      STAFF_CONSENT_FALLBACK_GROUP_ID,
    ]) {
      const start = markup.indexOf(`data-testid="org-oauth-consent-group-${id}"`);
      expect(start, id).toBeGreaterThan(-1);
      // The icon slot is the first span after the trigger's testid; the
      // trigger's own chevron svg sits after it, so read only up to the slot's close.
      const end = markup.indexOf("</span>", start);
      expect(end, id).toBeGreaterThan(start);
      const slot = markup.slice(start, end);
      expect(slot, id).toContain("<svg");
    }
  });

  it("keeps unmapped scopes visible in the fallback group — nothing is silently hidden", () => {
    const markup = render({ scopes: ["openid", "posting:read"] });
    expect(markup).toContain('data-testid="org-oauth-consent-group-other"');
    expect(markup).toContain('data-testid="org-oauth-scope-openid"');
    expect(markup).toContain("すべての権限を見る(2件)");
  });

  it("names WHICH FACE authorizes: organization, realm badge, and the acting staff member (ADR-0175 R5)", () => {
    const markup = render();
    expect(markup).toContain('data-testid="org-oauth-consent-account"');
    expect(markup).toContain('data-testid="org-oauth-consent-realm"');
    expect(markup).toContain("採用チーム");
    expect(markup).toContain("Example Corp");
    expect(markup).toContain("担当者: Taro Recruiter · taro@example.com");
  });

  it("writes the audit attribution into the keepalive line — actions record as the staff member", () => {
    const markup = render();
    expect(markup).toContain("操作はTaro Recruiterとして記録されます。");
  });
});

describe("staff OAuth consent trust frame", () => {
  it("states that candidate accounts stay out of reach", () => {
    const markup = render();
    expect(markup).toContain('data-testid="org-oauth-consent-trust-cannot"');
    expect(markup).toContain("候補者アカウントへのアクセスはできません");
  });

  it("shows the return-host line from the stored grant's redirect host", () => {
    const markup = render();
    expect(markup).toContain('data-testid="org-oauth-consent-trust-return"');
    expect(markup).toContain("claude.ai");
  });

  it("omits the return-host line entirely when no host was derivable (fail-closed)", () => {
    const markup = render({ returnHost: null });
    expect(markup).toContain('data-testid="org-oauth-consent-trust"');
    expect(markup).not.toContain('data-testid="org-oauth-consent-trust-return"');
  });

  it("says first, before the buttons, that the app then views and acts without asking again", () => {
    const markup = render();
    expect(elementByTestId(markup, "org-oauth-consent-trust").children[0]?.text).toBe(
      "許可すると、このアプリは再確認なしで、これらの権限の範囲で閲覧と操作ができます。matchwireが操作のたびに確認を求めることはありません。",
    );
    expect(elementByTestId(markup, "org-oauth-consent-trust-acts-text").text).toBe(
      elementByTestId(markup, "org-oauth-consent-trust").children[0]?.text,
    );
  });

  it("a grant with no write scope says view only, and promises no action", () => {
    const markup = render({ scopes: ["posting:read", "pipeline:read", "offline_access"] });
    expect(elementByTestId(markup, "org-oauth-consent-trust").children[0]?.text).toBe(
      "許可すると、このアプリは再確認なしで、これらの権限の範囲で閲覧できます。",
    );
  });

  it("names the ending of a connection with the word on the Settings button", () => {
    expect(elementByTestId(render(), "org-oauth-consent-trust-revoke-text").text).toBe(
      "設定の「AIエージェント」でこのアプリの接続を失効すると、このアカウントの全セッションで同意が消え、以後の閲覧・操作・接続の更新が止まります。過去の操作や共有済みの情報は取り消せません。",
    );
  });
});

describe("staff OAuth consent decision row: two buttons that do not fit one line stack", () => {
  function classesAt(markup: string, start: number): string[] {
    const tag = markup.slice(start, markup.indexOf(">", start));
    return (tag.match(/class="([^"]*)"/)?.[1] ?? "").split(" ");
  }

  it("the row wraps and keeps its gap; the buttons keep their share of it and their order, deny then approve", () => {
    const markup = render();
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
    expect(markup.slice(deny, approve)).toContain("</button>");
    expect(deny).toBeLessThan(approve);
    const rowClasses = classesAt(markup, row);
    for (const token of ["flex", "flex-wrap", "gap-2.5", "lg:justify-end"]) {
      expect(rowClasses, token).toContain(token);
    }
    // No width decides the stacking, and the stacked order is the DOM order.
    expect(rowClasses.filter((token) => /flex-col|-reverse|order-/.test(token))).toEqual([]);
    for (const button of [deny, approve]) {
      const classes = classesAt(markup, button);
      for (const token of ["flex-1", "justify-center", "lg:max-w-36", "lg:flex-none"]) {
        expect(classes, token).toContain(token);
      }
      expect(classes.filter((token) => /(^|:)-?(min-w-|order-|w-)/.test(token))).toEqual([]);
    }
  });
});

describe("staff OAuth consent group row: the tag moves under the name where the name would not keep its width", () => {
  it("the row is icon, the wrapping pair, chevron; the pair is name then tag, and the name's base width decides the wrap", () => {
    const markup = render({ scopes: ["openid", ...FULL_GRANT] });
    for (const id of [
      ...STAFF_CONSENT_GROUPS.map((group) => group.id),
      STAFF_CONSENT_FALLBACK_GROUP_ID,
    ]) {
      const row = elementByTestId(markup, `org-oauth-consent-group-${id}`);
      expect(row.tag, id).toBe("button");
      const [icon, pair, chevron, ...rest] = row.children;
      expect(rest, id).toEqual([]);
      expect(icon?.tag, id).toBe("span");
      expect(icon?.children[0]?.tag, id).toBe("svg");
      expect(chevron?.tag, id).toBe("svg");
      expect(pair?.tag, id).toBe("span");
      for (const token of ["flex", "min-w-0", "flex-1", "flex-wrap", "gap-x-2.5", "gap-y-1"]) {
        expect(pair?.classes, `${id} ${token}`).toContain(token);
      }
      const [name, tag, ...more] = pair?.children ?? [];
      expect(more, id).toEqual([]);
      for (const token of ["min-w-min", "flex-1", "basis-24"]) {
        expect(name?.classes, `${id} ${token}`).toContain(token);
      }
      expect(name?.text, id).not.toBe("");
      // The fallback group has no tag: its pair holds the name alone.
      if (id === "other") {
        expect(tag, id).toBeUndefined();
      } else {
        expect(tag?.text, id).not.toBe("");
        // A tag wider than the pair wraps inside itself instead of leaving it.
        for (const token of ["max-w-full", "whitespace-normal"]) {
          expect(tag?.classes, `${id} ${token}`).toContain(token);
        }
        expect(row.text, id).toBe(`${name?.text}${tag?.text}`);
      }
    }
  });
});

describe("staff OAuth consent, as a person in the evaluator seat reads it", () => {
  // What the loader hands the evaluator's form: the seat, and only the scopes
  // an acceptance would grant.
  const EVALUATOR_GRANT = [
    "evaluation:read",
    "evaluation:write",
    "material:write",
    "offline_access",
  ];
  const asEvaluator = (overrides: Partial<Record<string, unknown>> = {}) =>
    render({ seat: "evaluator", scopes: EVALUATOR_GRANT, ...overrides });

  it("says what the seat does, in the seat's words, and draws one group of its three permissions", () => {
    const markup = asEvaluator();
    expect(elementByTestId(markup, "org-oauth-consent-lead").text).toBe(
      "Codexが求める以下の権限は、Example Corpであなたに依頼された評価に限られます。",
    );
    expect(markup).toContain(
      "担当の候補者の評価とコメントを保存する。自分が依頼した未完了の評価依頼は取り消せます。",
    );
    expect(markup).toContain("依頼された評価と候補者のスキル・職歴・開示された資料の一覧を読む");
    expect(markup).toContain("すべての権限を見る(4件)");
    const row = elementByTestId(markup, "org-oauth-consent-group-requestedEvaluations");
    expect(row.text).toBe("依頼された評価閲覧・操作");
    expect(row.children[0]?.children[0]?.tag).toBe("svg");
    for (const scope of [
      "evaluation_read",
      "evaluation_write",
      "material_write",
      "offline_access",
    ]) {
      expect(markup).toContain(`data-testid="org-oauth-scope-${scope}"`);
    }
    expect(elementByTestId(markup, "org-oauth-consent-trust-cannot-text").text).toBe(
      "求人、候補者の一覧、メッセージ、選考は扱えません。メンバーの追加・削除、組織設定の変更、候補者アカウントへのアクセスもできません。同じメールアドレスでも、候補者アカウントは別のアカウントです。利用規約への同意とアカウントの削除は本人だけができます。",
    );
    expect(elementByTestId(markup, "org-oauth-consent-trust-revoke-text").text).toBe(
      "設定の「AIエージェント」でこのアプリの接続を失効すると、このアカウントの全セッションで同意が消え、以後の閲覧・操作・接続の更新が止まります。過去の操作や共有済みの情報は取り消せません。",
    );
    // The seat grants a write scope, so the first row says view and act.
    expect(elementByTestId(markup, "org-oauth-consent-trust").children[0]?.text).toBe(
      "許可すると、このアプリは再確認なしで、これらの権限の範囲で閲覧と操作ができます。matchwireが操作のたびに確認を求めることはありません。",
    );
    expect(elementByTestId(markup, "org-oauth-consent-trust-acts-text").text).toBe(
      elementByTestId(markup, "org-oauth-consent-trust").children[0]?.text,
    );
  });

  it("an evaluator granted a read scope alone reads the view-only form", () => {
    const markup = asEvaluator({ scopes: ["evaluation:read", "offline_access"] });
    expect(elementByTestId(markup, "org-oauth-consent-trust-acts-text").text).toBe(
      "許可すると、このアプリは再確認なしで、これらの権限の範囲で閲覧できます。",
    );
  });

  it("draws none of the hiring team's lines or groups, and keeps the face: title, badge, staff member", () => {
    const markup = asEvaluator();
    for (const line of [
      "求人票・会社情報を整える",
      "候補者とのやりとりを読み、下書き・送信する",
      "選考を進め、分析を読む",
      "採用の事実を読んだり",
      "設定 › 接続から",
    ]) {
      expect(markup, line).not.toContain(line);
    }
    for (const group of [...STAFF_CONSENT_GROUPS.map((entry) => entry.id), "other"]) {
      expect(markup, group).not.toContain(`data-testid="org-oauth-consent-group-${group}"`);
    }
    expect(markup).toContain("Codexを採用チームに接続しますか?");
    expect(markup).toContain("担当者: Taro Recruiter · taro@example.com");
  });

  it("posts which form was drawn beside the grant; the hiring team's form posts no such field", () => {
    const field = '<input type="hidden" name="consent_seat" value="evaluator"/>';
    expect(asEvaluator()).toContain(field);
    expect(render()).not.toContain('name="consent_seat"');
  });
});

it.each([
  ["full", ["posting:read"], "求人の閲覧"],
  ["full", ["search:read"], "求人を検索し、自社の求人にマッチした候補者の情報を開示範囲内で読む"],
  ["full", ["material:write"], "許可された範囲で候補者に資料の共有を依頼する"],
  ["full", ["brief:read"], "求人ブリーフと組織共通の要件の閲覧"],
  ["full", ["brief:write"], "求人ブリーフの更新・組織共通の要件の変更や削除"],
  [
    "full",
    ["notification:write"],
    "機能が有効な場合に、求人のWebhook配信先を追加・変更・削除する。配信先は、求人の通知イベントをmatchwireの外のアドレスへ送ります。",
  ],
  ["full", ["intent:write"], "求人を提案する・届いた興味を断る・マッチを見送る"],
  ["full", ["openid", "offline_access", "posting_write"], ""],
  [
    "evaluator",
    ["evaluation:read"],
    "依頼された評価と候補者のスキル・職歴・開示された資料の一覧を読む",
  ],
  [
    "evaluator",
    ["evaluation:write"],
    "担当の候補者の評価とコメントを保存する。自分が依頼した未完了の評価依頼は取り消せます。",
  ],
  ["evaluator", ["material:write"], "依頼された評価のために経歴書をリクエストする"],
  ["evaluator", ["offline_access"], ""],
  ["evaluator", [], ""],
] as const)("limits the %s seat to %j", (seat, scopes, expected) => {
  const markup = render({ seat, scopes });
  expect(elementByTestId(markup, "org-oauth-consent-summary").text).toBe(expected);
  if (seat === "evaluator") {
    if (expected)
      expect(elementByTestId(markup, `org-oauth-scope-${scopes[0]?.replace(":", "_")}`).text).toBe(
        expected,
      );
    else {
      expect(markup).toContain("この接続は許可されません");
      // A refused screen grants nothing, so it says nothing of what the app can then do.
      expect(markup).not.toContain('data-testid="org-oauth-consent-trust-acts"');
      expect(markup).not.toContain("再確認なしで");
      expect(markup).not.toContain("接続を更新できます");
      expect(markup).not.toContain('value="accept"');
    }
  }
});

it("offers a single choice of access only when the person could read and act", () => {
  for (const scopes of [["openid"], ["evaluation:read"], ["evaluation:write"]]) {
    const markup = render({ scopes });
    expect(markup).not.toContain('name="tier"');
    expect(markup).not.toContain("権限を絞っても");
  }
  const mixed = render({ scopes: ["extra:read", "evaluation:write"] });
  expect(mixed.match(/name="tier"/g)).toHaveLength(2);
  expect(mixed).toContain("権限を絞っても");
  expect(mixed).toContain('name="screen" value="shown"');
  expect(mixed.indexOf('name="tier"')).toBeLessThan(
    mixed.indexOf('data-testid="org-oauth-consent-summary"'),
  );
});
