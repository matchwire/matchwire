// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/search";
import SearchPage from "./search";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "22222222-2222-4222-8222-222222222222";
let container: HTMLElement;
let root: Root;
let actionCallCount = 0;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("calls the append-only action once for repeated star clicks in the same tick", async () => {
  actionCallCount = 0;
  const loaderData = {
    q: "",
    tab: "browse" as const,
    page: 1,
    interpretationUnavailable: false,
    band: {
      occupations: [],
      locations: [],
      salaryRows: [],
      officeFrequency: null,
      employmentTypes: [],
      skills: [],
    },
    overridden: { occ: false, loc: false, sal: false, office: false, emp: false, skl: false },
    anyOverride: false,
    baselineTokens: { occ: [], loc: [], sal: [], office: [], emp: [], skl: [] },
    employmentOptions: [],
    count: { total: 1, newLast7Days: 0, byCurrency: [] },
    browse: {
      total: 1,
      rows: [
        {
          jobId: JOB_ID,
          orgName: "ACME",
          publishedAt: new Date("2026-08-20T00:00:00Z"),
          facts: { title: "Engineer", summary: null, published: true },
        },
      ],
      nextCursor: null,
    },
    interests: [],
    savedJobIds: [],
  };
  const router = createMemoryRouter(
    [
      {
        path: "/search",
        loader: () => loaderData,
        HydrateFallback: () => null,
        Component: () => <SearchPage {...({ loaderData } as unknown as Route.ComponentProps)} />,
      },
      {
        // The star writes to the job page's action; the write never settles here.
        path: "/search/:jobId",
        action: async () => {
          actionCallCount += 1;
          return await new Promise(() => undefined);
        },
      },
    ],
    { initialEntries: ["/search"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const star = container.querySelector<HTMLButtonElement>(`[data-testid='job-star-${JOB_ID}']`);
  expect(star).not.toBeNull();
  await act(async () => {
    star?.click();
    star?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(actionCallCount).toBe(1);
  // The in-flight write shows on the button while it lasts.
  expect(star?.getAttribute("aria-busy")).toBe("true");
});
