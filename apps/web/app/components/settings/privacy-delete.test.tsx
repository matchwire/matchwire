import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { PrivacyDeleteSection } from "./privacy-delete";

/**
 * The shared deletion section (the settings modal's data tab): the honest
 * consequence list stays in lockstep with what the candidate door does —
 * the whole person's synchronous erasure, or (for an organization seat
 * holder) the candidate account's close that leaves the person standing —
 * and the two-step confirmation keeps the erase form out of the initial
 * markup.
 */

function render(
  overrides: { lastAdminRefused?: boolean; keepsOrganizationSeat?: boolean } = {},
): string {
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => (
        <PrivacyDeleteSection
          name="Taro Candidate"
          keepsOrganizationSeat={overrides.keepsOrganizationSeat ?? false}
          lastAdminRefused={overrides.lastAdminRefused ?? false}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

describe("account deletion consequences", () => {
  // `erasePerson` cascades synchronously without notifications or synthetic withdrawals.
  it("preserves the eight consequences", () => {
    const markup = render();
    for (const item of [
      "プロフィールと全ての更新履歴",
      "検索用に分割した文章と、その内容を数値に変換したデータ。検索結果に表示されなくなります。",
      "自分が送信したメッセージ",
      "選考と面接日程",
      "組織のメンバーシップ",
      "通知設定などの各種設定",
      "要配慮個人情報",
      "アカウント間の連携リンク",
    ]) {
      expect(markup).toContain(item);
    }
  });

  it("explains that closing the candidate account preserves staff access, identity and organization membership", () => {
    const markup = render({ keepsOrganizationSeat: true });
    expect(markup).toContain('data-mode="close"');
    for (const item of [
      "候補者アカウントのサインイン情報とセッション",
      "プロフィールと全ての更新履歴",
      "検索用に分割した文章と、その内容を数値に変換したデータ。検索結果に表示されなくなります。",
      "候補者として送信したメッセージ",
      "選考と面接日程",
      "候補者向けの各種設定",
      "要配慮個人情報",
    ]) {
      expect(markup).toContain(item);
    }
    expect(markup).not.toContain("組織のメンバーシップ");
    expect(markup).not.toContain("アカウント間の連携リンク");
    // What stays, and where full erasure now lives.
    expect(markup).toContain(
      "企業アカウントは、組織の席・サインイン情報・企業側でのチャットを含めて残ります。",
    );
    expect(markup).toContain("企業アカウントの設定の「データ」タブから行えます");
    expect(markup).toContain("候補者アカウントを削除する");
    expect(markup).not.toContain("完全に削除する");
  });

  it("omits the erase form before the initial click in two-step deletion", () => {
    const markup = render();
    expect(markup).toContain('data-testid="delete-start"');
    expect(markup).not.toContain("data-confirm-armed");
    expect(markup).not.toContain('value="erase"');
  });

  it("links the last_admin refusal banner to /org/members", () => {
    const markup = render({ lastAdminRefused: true });
    expect(markup).toContain('data-testid="delete-error"');
    expect(markup).toContain('href="/org/members"');
  });
});
