import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/company-tell";
import CompanyTellPage from "./company-tell";

const ROW_A = "00000000-0000-4000-9000-000000000001";
const ROW_B = "00000000-0000-4000-9000-000000000002";

function renderPage(loaderData: Record<string, unknown>): string {
  const Stub = createRoutesStub([
    {
      path: "/company/tell",
      Component: () => <CompanyTellPage {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/company/tell"]} />
    </I18nextProvider>,
  );
}

describe("return destination after initial setup detours", () => {
  function renderUnderShell(onboardingReturnTo: string | null): string {
    const shell = { shell: { onboarded: onboardingReturnTo === null }, onboardingReturnTo };
    const Stub = createRoutesStub([
      {
        id: "layouts/staff-shell",
        path: "/",
        loader: () => shell,
        children: [
          {
            path: "company/tell",
            Component: () => (
              <CompanyTellPage
                {...({ loaderData: { version: 0, rows: [] } } as unknown as Route.ComponentProps)}
              />
            ),
          },
        ],
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub
          initialEntries={["/company/tell"]}
          hydrationData={{ loaderData: { "layouts/staff-shell": shell } }}
        />
      </I18nextProvider>,
    );
  }

  it("preserves an optional destination on the /company breadcrumb", () => {
    expect(renderUnderShell("/evaluation-requests")).toContain(
      'href="/company?returnTo=%2Fevaluation-requests"',
    );
    const bare = renderUnderShell(null);
    expect(bare).toContain('href="/company"');
    expect(bare).not.toContain("returnTo");
  });
});

describe("/company/tell structure", () => {
  it("orders all five category sections after an introductory sentence", () => {
    const markup = renderPage({ version: 0, rows: [] });
    const positions = ["meet", "decline", "salary", "talking", "avoid"].map((category) =>
      markup.indexOf(`data-testid="company-tell-section-${category}"`),
    );
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(markup).toContain(
      "ここに書いた既定は全求人のブリーフに継承され、求人側で上書きできます。変更は各求人の担当が反映するまで効きません。",
    );
    for (const heading of [
      "共通して会いたい人",
      "共通して見送る",
      "年収の共通方針",
      "語り方の原則",
      "使わない表現",
    ]) {
      expect(markup).toContain(heading);
    }
    // Empty sections say so and still carry their add form.
    expect(markup).toContain("まだ既定がありません。");
    expect(markup).toContain('data-testid="company-tell-add-meet"');
  });

  it("renders static values with edit and delete controls and row test ids", () => {
    const markup = renderPage({
      version: 2,
      rows: [
        { id: ROW_A, category: "meet", text: "Meet self-starters" },
        { id: ROW_B, category: "avoid", text: "Pressure through comparisons" },
      ],
    });
    expect(markup).toContain(`data-testid="company-tell-row-${ROW_A}"`);
    expect(markup).toContain(`data-testid="company-tell-row-${ROW_B}"`);
    expect(markup).toContain("Meet self-starters");
    expect(markup).toContain('data-testid="company-tell-row-edit"');
    expect(markup).toContain('data-testid="company-tell-row-delete"');
    // No amber anywhere — saving defaults is a form save, not a decision act.
    expect(markup).not.toContain("amber");
  });
});
