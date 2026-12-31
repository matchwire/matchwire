import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { DataSettings } from "./data-settings";

function render(): string {
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => (
        <DataSettings
          keepsOrganizationSeat={false}
          name="Taro Candidate"
          action="/api/settings-data"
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

describe("data tab row wording", () => {
  // Goes with the decision it holds, in the pull request that supersedes D-466.
  it("shows only export and account deletion sections without switches (D-466)", () => {
    const markup = render();
    const retired = "the data tab's third section and its measurement switch are retired (D-466)";
    const headings = [...markup.matchAll(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/g)].map((match) => match[1]);
    // The last two head the lists inside the closure section.
    expect(headings, retired).toEqual(["エクスポート", "退会", "削除されるもの", "残るもの"]);
    expect(markup, retired).not.toContain('role="switch"');
  });

  it("uses two export rows with trailing button-styled anchors and no plain text links", () => {
    const markup = render();
    for (const [testId, href] of [
      ["privacy-export-link", "/profile/export"],
      ["privacy-export-archive-link", "/profile/export/archive"],
    ] as const) {
      const anchorStart = markup.lastIndexOf("<a", markup.indexOf(`data-testid="${testId}"`));
      const anchor = markup.slice(anchorStart, markup.indexOf(">", anchorStart) + 1);
      expect(anchor).toContain(`href="${href}"`);
      // The primary action face is solid, not a text link or outline action.
      expect(anchor).not.toContain("hover:underline");
    }
    // Row grammar: label + one-line description around each verb.
    expect(markup).toContain('data-testid="data-export-heading"');
    expect(markup).toContain(">エクスポート</h2>");
    expect(markup).toContain("データをエクスポート");
    expect(markup).toContain("JSON Resume形式");
    expect(markup).toContain("資料つきでエクスポート");
  });

  it("uses a danger trigger for deletion like connection revocation and lists consequences below", () => {
    const markup = render();
    const trigger = markup.slice(
      markup.lastIndexOf("<button", markup.indexOf('data-testid="delete-start"')),
      markup.indexOf('data-testid="delete-start"') + 40,
    );
    expect(trigger).toContain("border-error-text");
    // The consequence enumeration stays permanently visible below the row.
    expect(markup).toContain('data-testid="data-account-closure-heading"');
    expect(markup).toContain(">退会</h2>");
    expect(markup).toContain('data-testid="delete-consequences"');
    expect(markup).toContain("アカウントの削除");
    expect(markup).toContain("削除は即時に実行され");
  });
});
