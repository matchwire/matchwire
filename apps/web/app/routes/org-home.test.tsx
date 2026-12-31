import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/org-home";
import { shouldRevalidate as homeShouldRevalidate } from "./home";
import OrgHome, { meta as orgHomeMeta, shouldRevalidate } from "./org-home";

const emptyBucket = { entries: [], totalCount: 0 };

function renderOrgHome(isEvaluator: boolean): string {
  const loaderData = {
    shell: {
      email: "staff@example.com",
      isAdmin: false,
      isEvaluator,
      decisionCount: 0,
    },
    top: {
      schedule: emptyBucket,
      reply: emptyBucket,
      advance: emptyBucket,
      evaluate: emptyBucket,
      matched: emptyBucket,
    },
    advanceVerdicts: {},
    board: isEvaluator ? null : [],
    weekConsidered: null,
    dayOneHref: null,
  };
  const Stub = createRoutesStub([
    {
      path: "/org",
      Component: () => <OrgHome {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org"]} />
    </I18nextProvider>,
  );
}

describe("staff home on /org", () => {
  it("renders one staff home and leaves AppShell to the layout", () => {
    for (const isEvaluator of [false, true]) {
      const markup = renderOrgHome(isEvaluator);
      expect(markup.match(/data-testid="home-staff"/g), String(isEvaluator)).toHaveLength(1);
      expect(markup).not.toContain('data-testid="shell-header"');
      expect(markup).not.toContain('data-testid="shell-nav"');
      expect(markup).not.toContain('data-testid="home-candidate"');
    }
  });

  it("shares shouldRevalidate with root home", () => {
    expect(shouldRevalidate).toBe(homeShouldRevalidate);
  });
});

describe("staff home document title", () => {
  it("uses loader metaTitle for the browser tab", () => {
    const metaTitle = jaTestInstance().t("home:staffHome.metaTitle");
    expect(orgHomeMeta({ loaderData: { metaTitle } } as unknown as Route.MetaArgs)).toEqual([
      { title: metaTitle },
    ]);
    expect(orgHomeMeta({ loaderData: undefined } as unknown as Route.MetaArgs)).toEqual([
      { title: "matchwire" },
    ]);
  });
});
