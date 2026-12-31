import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { byTestId, childElements, childTags, texts } from "../../testing/markup-tree";
import { StaffDataSettings, type StaffDataSettingsData } from "./staff-data-settings";

/**
 * The staff data tab: two sections under section headings, each with its
 * row always drawn and no Banner on open — the loader carries no last-admin
 * judgement, so the static render matches what a sole admin sees. Leaving
 * a seat has its own label. Candidates use “Delete account” instead. Only
 * staff without a candidate account see the full-erasure row. A link to
 * candidate settings replaces it for dual-account holders. The refusal
 * Banners are pinned in `staff-settings-modal.interaction.test.tsx`.
 */

function render(overrides: Partial<StaffDataSettingsData> = {}): string {
  const data: StaffDataSettingsData = {
    name: "Hana Staff Member",
    orgOnly: true,
    connections: { ending: [], staying: [] },
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => <StaffDataSettings data={data} action="/api/org-settings-data" />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

describe("leaving an organization", () => {
  it("uses membership departure wording instead of candidate account deletion", () => {
    const markup = render();
    expect(markup).toContain("組織の席を離れる");
    expect(markup).toContain('data-testid="leave-start"');
    expect(markup).not.toContain("アカウントの削除");
    expect(markup).not.toContain("アカウントを削除する");
  });

  it("omits both forms before the first click in two-step confirmation", () => {
    const markup = render();
    expect(markup).not.toContain("data-confirm-armed");
    expect(markup).not.toContain('value="erase"');
    expect(markup).not.toContain('value="erase-person"');
  });
});

describe("section headings and rows without initial banners", () => {
  it("renders two text-section h2 headings and both rows without a banner on opening", () => {
    const markup = render();
    const headings = [...markup.matchAll(/<h2 class="([^"]*)">([^<]*)<\/h2>/g)].map((match) => ({
      classes: match[1]?.split(" ") ?? [],
      text: match[2],
    }));
    expect(headings.map((heading) => heading.text)).toEqual([
      "組織の席を離れる",
      "個人データの完全削除",
    ]);
    for (const heading of headings) expect(heading.classes).toContain("text-section");
    expect(markup).not.toContain("<h4");
    expect(markup).toContain('data-testid="leave-start"');
    expect(markup).toContain('data-testid="erase-person-start"');
    expect(markup).not.toContain('data-testid="delete-error"');
    expect(markup).not.toContain('data-testid="erase-blocked"');
    expect(markup).not.toContain('href="/org/members"');
    // Nor in other words. Goes in the pull request that supersedes D-175.
    const tab = byTestId(parseFragment(markup), "staff-data-delete");
    const [leave, erase] = childElements(tab);
    expect(
      [tab, leave, childElements(leave)[1], erase, childElements(erase)[1]].map(childTags),
      "the last-admin band that stood before any press is retired (D-175)",
    ).toEqual([
      ["section", "section"],
      ["h2", "div"],
      ["div", "div"],
      ["h2", "div"],
      ["div", "div"],
    ]);
  });

  it("omits dividers between sections", () => {
    const markup = render();
    expect(markup).not.toContain("border-t");
  });
});

describe("permanent personal data deletion", () => {
  it("offers organization-only users deletion and lists consequences for every organization", () => {
    const markup = render();
    expect(markup).toContain('data-testid="erase-person-start"');
    expect(markup).toContain("個人データの完全削除");
    // The enumeration says EVERY organization's seat dies with the data.
    expect(markup).toContain("所属する全組織の席（メンバーシップ・ロール・割当）");
    expect(markup).toContain("全組織のサインイン情報とセッション");
    expect(markup).toContain("氏名・メールアドレス・プロフィール・通知設定などの個人データ");
    expect(markup).toContain("本人と結び付けられない組織の資産");
  });

  it("names the connections that end under what is deleted and the others under what remains", () => {
    const organization = { organizationId: "org-1", organizationName: "採用会社" };
    const markup = render({
      connections: {
        ending: [{ ...organization, provider: "google_drive", accountLabel: "own@example.com" }],
        staying: [{ ...organization, provider: "notion", accountLabel: "Recruiting workspace" }],
      },
    });
    const tree = parseFragment(markup);
    const deleted = childElements(byTestId(tree, "erase-consequences"));
    expect(deleted).toHaveLength(4);
    expect(texts(deleted[3])).toEqual(["採用会社のGoogle Driveとの接続（own@example.com）"]);
    const remaining = childElements(byTestId(tree, "erase-remaining-connections"));
    expect(remaining.flatMap(texts)).toEqual([
      "採用会社のNotionとの接続は残ります。Recruiting workspaceが自分のものであれば、個人データを削除する前に、設定の「接続」タブで接続を切ってください。",
    ]);
  });

  it("draws the three deleted items and no second list without a connection", () => {
    const markup = render();
    expect(childElements(byTestId(parseFragment(markup), "erase-consequences"))).toHaveLength(3);
    expect(markup).not.toContain('data-testid="erase-remaining-connections"');
  });

  it("directs users with a candidate account to that realm instead of offering deletion", () => {
    const markup = render({ orgOnly: false });
    expect(markup).not.toContain('data-testid="erase-person-start"');
    expect(markup).not.toContain('data-testid="erase-blocked"');
    expect(markup).toContain('data-testid="erase-candidate-realm-notice"');
    expect(markup).toContain('data-testid="leave-start"');
    expect(markup).toContain("候補者アカウントの設定");
  });
});
