import { CORE_CANDIDATE_OAUTH_SCOPES } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { elementByTestId } from "../components/auth/consent-group-row.test-helper";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import type { Route } from "./+types/oauth-consent";
import OAuthConsent from "./oauth-consent";

const FULL_GRANT = [...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"];

function render(
  overrides: Partial<Record<string, unknown>> = {},
  actionData?: Record<string, unknown>,
): string {
  const loaderData = {
    metaTitle: "Authorize connection — matchwire",
    clientName: "Codex",
    scopes: FULL_GRANT,
    addedScopeLabels: {},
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
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/oauth-consent"]} />
    </I18nextProvider>,
  );
}

describe("OAuth consent scope labels", () => {
  it("shows the candidate-facing meaning instead of raw scope identifiers", () => {
    const markup = render({ scopes: ["search:read", "material:read", "material:write"] });
    expect(markup).toContain("求人の検索・閲覧");
    expect(markup).toContain("資料の閲覧");
    expect(markup).toContain("資料の追加・更新");
    expect(markup).not.toContain(">search:read<");
    expect(markup).not.toContain(">material:read<");
    expect(markup).not.toContain(">material:write<");
  });
});

describe("OAuth consent: a scope a loaded EE module added", () => {
  it("draws it in the fallback group with the line the loader handed over, after the core groups", () => {
    const markup = render({
      scopes: ["search:read", "test_ee:read", "offline_access"],
      addedScopeLabels: { "test_ee:read": "test-ee scope, candidate (ja)" },
    });
    expect(markup).toContain('data-testid="oauth-consent-group-other"');
    expect(markup).toContain("その他の権限");
    expect(markup).toContain('data-testid="oauth-scope-test_ee_read"');
    expect(markup).toContain("test-ee scope, candidate (ja)");
    expect(markup).not.toContain(">test_ee:read<");
    // The core row keeps its own group, ahead of the fallback one.
    expect(markup).toContain('data-testid="oauth-consent-group-market"');
    expect(markup.indexOf('data-testid="oauth-consent-group-market"')).toBeLessThan(
      markup.indexOf('data-testid="oauth-consent-group-other"'),
    );
    expect(markup).toContain("すべての権限を見る(3件)");
  });

  it("without a line from the loader the scope shows as its own string, and a line for a scope not granted draws nothing", () => {
    const markup = render({
      scopes: ["test_ee:read"],
      addedScopeLabels: { "test_other:read": "never granted" },
    });
    expect(markup).toContain('data-testid="oauth-scope-test_ee_read"');
    expect(markup).toContain(">test_ee:read<");
    expect(markup).not.toContain("never granted");
  });
});

describe("OAuth consent grouped disclosure", () => {
  it("renders the full 17-scope grant as 16 scope rows across seven groups plus the keepalive line", () => {
    const markup = render();
    for (const scope of CORE_CANDIDATE_OAUTH_SCOPES) {
      expect(markup).toContain(`data-testid="oauth-scope-${scope.replaceAll(":", "_")}"`);
    }
    expect(markup).toContain('data-testid="oauth-scope-offline_access"');
    for (const group of [
      "market",
      "profile",
      "selection",
      "messages",
      "materials",
      "notifications",
      "privacy",
    ]) {
      expect(markup).toContain(`data-testid="oauth-consent-group-${group}"`);
    }
    // Nothing lands in the fallback bucket on the default grant.
    expect(markup).not.toContain('data-testid="oauth-consent-group-other"');
    // The disclosure label counts the grant's actual scope strings (17).
    expect(markup).toContain("すべての権限を見る(17件)");
  });

  it("keeps the pre-refresh testid contract", () => {
    const markup = render();
    expect(markup).toContain('data-testid="oauth-consent-lead"');
  });

  it("draws only granted groups on a partial grant, with the actual count", () => {
    const markup = render({ scopes: ["search:read"] });
    expect(markup).toContain('data-testid="oauth-consent-group-market"');
    expect(markup).toContain('data-testid="oauth-scope-search_read"');
    for (const group of [
      "profile",
      "selection",
      "messages",
      "materials",
      "notifications",
      "privacy",
    ]) {
      expect(markup).not.toContain(`data-testid="oauth-consent-group-${group}"`);
    }
    // No offline_access in the grant = no keepalive row.
    expect(markup).not.toContain('data-testid="oauth-scope-offline_access"');
    expect(markup).toContain("すべての権限を見る(1件)");
  });

  it("keeps unmapped scopes visible in the fallback group — nothing is silently hidden", () => {
    const markup = render({ scopes: ["openid", "search:read"] });
    expect(markup).toContain('data-testid="oauth-consent-group-other"');
    expect(markup).toContain('data-testid="oauth-scope-openid"');
    expect(markup).toContain("すべての権限を見る(2件)");
  });

  it("shows the connected account with the candidate realm chip", () => {
    const markup = render();
    expect(markup).toContain('data-testid="oauth-consent-account"');
    expect(markup).toContain('data-testid="oauth-consent-realm"');
    expect(markup).toContain("Hana Verify");
    expect(markup).toContain("hana@example.com");
  });

  it("falls back to the email as the account name when the profile has none", () => {
    const markup = render({ account: { name: null, email: "hana@example.com" } });
    expect(markup).toContain('data-testid="oauth-consent-account"');
    expect(markup).toContain("hana@example.com");
  });
});

describe("OAuth consent carries no delegation tier", () => {
  it("the scopes are the whole decision: no delegation section, no checkbox, no delegate field — the scope groups alone", () => {
    const markup = render();
    expect(markup).not.toContain('type="checkbox"');
    // The scope disclosure still stands as the one permission surface.
    expect(markup).toContain('data-testid="oauth-consent-scopes-toggle"');
    expect(markup).toContain('data-testid="oauth-consent-group-selection"');
  });

  it("posts the decision through ONE form: both buttons are submitters carrying _action", () => {
    const markup = render();
    // One decision form: the signed grant rides exactly once (the retired
    // two-form layout carried it twice), and no hidden _action input remains —
    // the value now travels on the clicked submitter.
    expect(markup.match(/name="oauth_query"/g)).toHaveLength(1);
    expect(markup).not.toMatch(/<input[^>]*name="_action"/);
    const approve = markup.match(/<button[^>]*data-testid="oauth-consent-approve"[^>]*>/)?.[0];
    const deny = markup.match(/<button[^>]*data-testid="oauth-consent-deny"[^>]*>/)?.[0];
    expect(approve).toContain('name="_action"');
    expect(approve).toContain('value="accept"');
    expect(deny).toContain('name="_action"');
    expect(deny).toContain('value="deny"');
  });
});

describe("OAuth consent trust frame", () => {
  it("shows the return-host line from the stored grant's redirect host", () => {
    const markup = render();
    expect(markup).toContain('data-testid="oauth-consent-trust-return"');
    expect(markup).toContain("claude.ai");
  });

  it("names accepting the Terms of Service among what the connection cannot do", () => {
    // The canon's two person-only acts (§5): accepting the Terms and deleting
    // the account. The employer twin pins its own cannot-line the same way.
    const markup = render();
    expect(markup).toContain('data-testid="oauth-consent-trust-cannot"');
    expect(markup).toContain("利用規約への同意");
    expect(markup).toContain("アカウントの削除");
  });

  it("omits the return-host line entirely when no host was derivable (fail-closed)", () => {
    const markup = render({ returnHost: null });
    expect(markup).toContain('data-testid="oauth-consent-trust"');
    expect(markup).not.toContain('data-testid="oauth-consent-trust-return"');
  });

  it("says first, before the buttons, that the app then views and acts without asking again", () => {
    const markup = render();
    expect(elementByTestId(markup, "oauth-consent-trust").children[0]?.text).toBe(
      "許可すると、このアプリは再確認なしで、これらの権限の範囲で閲覧と操作ができます。matchwireが操作のたびに確認を求めることはありません。",
    );
    expect(elementByTestId(markup, "oauth-consent-trust-acts-text").text).toBe(
      elementByTestId(markup, "oauth-consent-trust").children[0]?.text,
    );
  });

  it.each([[["search:read", "profile:read", "offline_access"]], [["openid", "offline_access"]]])(
    "a grant with no write scope %j says view only, and promises no action",
    (scopes) => {
      const markup = render({ scopes });
      expect(elementByTestId(markup, "oauth-consent-trust").children[0]?.text).toBe(
        "許可すると、このアプリは再確認なしで、これらの権限の範囲で閲覧できます。",
      );
      expect(elementByTestId(markup, "oauth-consent-trust-acts-text").text).not.toContain("操作");
    },
  );

  it("names the ending of a connection with the word on the Settings button", () => {
    expect(elementByTestId(render(), "oauth-consent-trust-revoke-text").text).toBe(
      "設定の「AIエージェント」でこのアプリの接続を失効すると、このアカウントの全セッションで同意が消え、以後の閲覧・操作・接続の更新が止まります。このアプリが登録した配信先も削除されます。過去の操作や共有済みの情報は取り消せません。",
    );
  });
});

describe("OAuth consent: a decision cut off before the verdict (D-248)", () => {
  it("says so in the card's own error Banner, with the decision buttons still there", () => {
    const markup = render({}, { transportFailed: true });
    expect(markup).toContain(jaCommon.error.sendFailed);
    expect(markup).toContain('role="alert"');
    // The face stays: the two decisions are still the retry.
    expect(markup).toContain('data-testid="oauth-consent-approve"');
    expect(markup).toContain('data-testid="oauth-consent-deny"');
  });

  it("a settled answer draws nothing of it", () => {
    expect(render()).not.toContain(jaCommon.error.sendFailed);
  });
});

describe("OAuth consent decision row: two buttons that do not fit one line stack", () => {
  function classesAt(markup: string, start: number): string[] {
    const tag = markup.slice(start, markup.indexOf(">", start));
    return (tag.match(/class="([^"]*)"/)?.[1] ?? "").split(" ");
  }

  it("the row wraps and keeps its gap; the buttons keep their share of it and their order, deny then approve", () => {
    const markup = render();
    const deny = markup.lastIndexOf("<button", markup.indexOf('data-testid="oauth-consent-deny"'));
    const approve = markup.lastIndexOf(
      "<button",
      markup.indexOf('data-testid="oauth-consent-approve"'),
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

describe("OAuth consent group row: the tag moves under the name where the name would not keep its width", () => {
  it("the row is icon, the wrapping pair, chevron; the pair is name then tag, and the name's base width decides the wrap", () => {
    const markup = render({ scopes: ["openid", ...FULL_GRANT] });
    for (const id of [
      "market",
      "profile",
      "selection",
      "messages",
      "materials",
      "notifications",
      "privacy",
      "other",
    ]) {
      const row = elementByTestId(markup, `oauth-consent-group-${id}`);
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

it.each([
  [
    ["search:read"],
    "求人の検索・閲覧と、マッチした求人に添えられる自分のプロフィール全文の閲覧",
    "閲覧",
  ],
  [["intent:write"], "興味を送って応募する", "操作"],
  [["application:write"], "選考の継続や辞退", "操作"],
  [["material:write"], "非公開でも、依頼に応じて資料", "操作"],
  [FULL_GRANT, "興味を送って応募する", "閲覧・操作"],
] as const)("summarizes only the granted candidate actions %j", (scopes, phrase, verb) => {
  const markup = render({ scopes });
  const summary = elementByTestId(markup, "oauth-consent-summary").text;
  expect(summary).toContain(phrase);
  const has = (scope: string) => scopes.some((key) => key === scope);
  expect(summary.includes("応募")).toBe(has("intent:write"));
  expect(summary.includes("電話番号")).toBe(has("material:write"));
  expect(summary.includes("面接")).toBe(has("application:write"));
  const group = has("intent:write")
    ? "profile"
    : has("application:write")
      ? "selection"
      : has("material:write")
        ? "materials"
        : "market";
  expect(
    elementByTestId(markup, `oauth-consent-group-${group}`).children[1]?.children[1]?.text,
  ).toBe(verb);
  if (has("intent:write"))
    expect(elementByTestId(markup, "oauth-scope-intent_write").text).toContain(
      "空き時間の登録・削除",
    );
  if (has("material:write"))
    expect(elementByTestId(markup, "oauth-scope-material_write").text).toContain(
      "コピーも回収できません",
    );
  if (has("application:write"))
    expect(elementByTestId(markup, "oauth-scope-application_write").text).toContain(
      "面接をキャンセル",
    );
});

it("does not infer an action from identity, renewal or an unknown grant", () => {
  const markup = render({ scopes: ["openid", "email", "offline_access", "intent_write"] });
  expect(elementByTestId(markup, "oauth-consent-summary").text).toBe("");
  expect(markup).not.toContain("応募");
});

it("offers a single choice of access only when the person could read and act", () => {
  for (const scopes of [["openid"], ["profile:read"], ["profile:write"]]) {
    const markup = render({ scopes });
    expect(markup).not.toContain('name="tier"');
    expect(markup).not.toContain("権限を絞っても");
  }
  const mixed = render({ scopes: ["extra:read", "profile:write"] });
  expect(mixed.match(/name="tier"/g)).toHaveLength(2);
  expect(mixed).toContain("権限を絞っても");
  expect(mixed).toContain('name="screen" value="shown"');
  expect(mixed.indexOf('name="tier"')).toBeLessThan(
    mixed.indexOf('data-testid="oauth-consent-summary"'),
  );
});
