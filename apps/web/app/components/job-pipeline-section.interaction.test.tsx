// @vitest-environment jsdom
import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useSearchParams } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { JobPipelineSection, type JobPipelineSectionData } from "./job-pipeline-section";

/**
 * The ended lens across a page turn: a page in the URL opens the lens, and
 * the numbered link back to page 1 — the parameter's absence — leaves it open.
 * A turn also places the lens (its root's `scrollIntoView`) and keeps the
 * router off the top; the mount and a same-page move do neither.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const JOB_ID = uuid(77);
const BASE_PATH = `/jobs/${JOB_ID}/pipeline`;

const DATA = {
  entries: [],
  pipelineMaterialStatuses: {},
  mutualBand: [],
  readings: { decisionNotes: {}, evalAnswers: {} },
  ended: {
    entries: [
      {
        candidacyId: uuid(901),
        personId: uuid(951),
        personName: "Taro Closed",
        endState: "withdrawn",
        endedAt: "2026-06-20T00:00:00Z",
      },
    ],
    total: 21,
    page: 2,
    pageSize: 20,
  },
} as unknown as JobPipelineSectionData;

let container: HTMLElement;
let root: Root;

// jsdom draws no layout and has no scrollIntoView; the stub records the
// element it was called on (the mock's `this`) and the options.
const scrollIntoView = vi.fn<(options?: ScrollIntoViewOptions) => void>();
beforeEach(() => {
  Element.prototype.scrollIntoView = scrollIntoView;
  scrollIntoView.mockClear();
});

/**
 * The section with its data following the URL the way the loader does — the
 * ended page is the URL's `endedPage` (absent = 1) — so a numbered link
 * changes `ended.page` and not only the location.
 */
function SectionFollowingUrl() {
  const [searchParams] = useSearchParams();
  const page = Number(searchParams.get("endedPage") ?? "1");
  return (
    <JobPipelineSection
      data={{ ...DATA, ended: { ...DATA.ended, page } }}
      jobId={JOB_ID}
      basePath={BASE_PATH}
    />
  );
}

async function mount(
  search: string,
  Component: ComponentType = () => (
    <JobPipelineSection data={DATA} jobId={JOB_ID} basePath={BASE_PATH} />
  ),
): Promise<ReturnType<typeof createMemoryRouter>> {
  const router = createMemoryRouter(
    [{ path: "/jobs/:jobId/pipeline", HydrateFallback: () => null, Component }],
    { initialEntries: [`${BASE_PATH}${search}`] },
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
  });
  return router;
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const lens = () => container.querySelector<HTMLElement>("[data-testid='room-ended']");

it("keeping sections open when returning from page two via page number one (AC12)", async () => {
  const router = await mount("?endedPage=2");
  expect(lens()?.dataset.state).toBe("open");
  const first = Array.from(container.querySelectorAll<HTMLAnchorElement>("nav a")).find(
    (link) => link.textContent === "1",
  );
  expect(first?.getAttribute("href")).toBe(BASE_PATH);
  await act(async () => {
    first?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(router.state.location.search).toBe("");
  expect(lens()?.dataset.state).toBe("open");
});

it("keeps a collapsed section open after navigating forward and back with page one", async () => {
  const router = await mount("");
  expect(lens()?.dataset.state).toBe("closed");
  await act(async () => {
    await router.navigate(`${BASE_PATH}?endedPage=2`);
  });
  expect(lens()?.dataset.state).toBe("open");
  await act(async () => {
    await router.navigate(BASE_PATH);
  });
  expect(lens()?.dataset.state).toBe("open");
});

it("keeps the section open after activating its heading on page two and returning to page one", async () => {
  const router = await mount("?endedPage=2");
  const toggle = container.querySelector<HTMLElement>("[data-testid='room-ended-toggle']");
  await act(async () => {
    toggle?.click();
  });
  expect(lens()?.dataset.state).toBe("open");
  await act(async () => {
    await router.navigate(BASE_PATH);
  });
  expect(lens()?.dataset.state).toBe("open");
});

it("scrolls the root to the heading once on returning to page one without mounting scroll or router reset (AC2)", async () => {
  const router = await mount("?endedPage=2", SectionFollowingUrl);
  expect(scrollIntoView).not.toHaveBeenCalled();
  const first = Array.from(container.querySelectorAll<HTMLAnchorElement>("nav a")).find(
    (link) => link.textContent === "1",
  );
  await act(async () => {
    first?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(router.state.location.search).toBe("");
  expect(router.state.preventScrollReset).toBe(true);
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
  expect(scrollIntoView.mock.contexts[0]).toBe(lens());
});

it("avoids scrolling when only ?panel= changes on the same page (AC2)", async () => {
  const router = await mount("?endedPage=2", SectionFollowingUrl);
  await act(async () => {
    await router.navigate(`${BASE_PATH}?endedPage=2&panel=${uuid(951)}`);
  });
  expect(router.state.location.search).toBe(`?endedPage=2&panel=${uuid(951)}`);
  expect(scrollIntoView).not.toHaveBeenCalled();
});
