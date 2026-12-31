// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData, useLocation } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  JOBS_PAGE_SIZE,
  jobsOwnerFacetOf,
  jobsOwnerOf,
  jobsTabOf,
  jobsTabOfRow,
  rowMatchesOwner,
} from "../lib/jobs-list-lens";
import { clampPage, pageCountOf } from "../lib/page-param";
import type { Route } from "./+types/jobs";
import JobsPage from "./jobs";

/**
 * The owner toggle's linkage (AC5): `aria-pressed` mirrors `owner=me`, a
 * click adds/removes it, choosing yourself in the select presses the toggle
 * too (both faces read the SAME URL state), and the select's first option
 * releases the lens. The harness loader runs the REAL lens folds over a
 * fixture ledger, so the linkage is proven against the shipping derivations.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const VIEWER = "00000000-0000-4000-8000-000000000009";
const OTHER = "00000000-0000-4000-8000-000000000002";

/** Two published jobs: the viewer owns one, a colleague owns the other. */
const LEDGER = [
  {
    jobId: "00000000-0000-4000-8000-000000000001",
    title: "My job",
    published: true,
    requisitionState: "open" as const,
    viewerIsOwner: true,
    owners: [{ personId: VIEWER, name: "Minoru Sato" }],
    convertedCount: 0,
  },
  {
    jobId: "00000000-0000-4000-8000-000000000003",
    title: "Another job",
    published: true,
    requisitionState: "open" as const,
    viewerIsOwner: false,
    owners: [{ personId: OTHER, name: "Hajime Hoshino" }],
    convertedCount: 0,
  },
];

/** The real loader's fold pipeline over the fixture — same lens functions, no db. */
function loaderFor(request: Request) {
  const searchParams = new URL(request.url).searchParams;
  const facet = jobsOwnerFacetOf(LEDGER, VIEWER);
  const owner = jobsOwnerOf(searchParams, facet);
  const tab = jobsTabOf(searchParams.get("tab"));
  const tabOfRow = (row: (typeof LEDGER)[number]) =>
    jobsTabOfRow({
      requisitionState: row.requisitionState,
      published: row.published,
      hasConvertedHire: row.convertedCount > 0,
    });
  const ownerRows = LEDGER.filter((row) => rowMatchesOwner(row, owner));
  const counts = { open: 0, draft: 0, closed: 0 };
  for (const row of ownerRows) counts[tabOfRow(row)] += 1;
  const tabRows = ownerRows.filter((row) => tabOfRow(row) === tab);
  const pageCount = pageCountOf(tabRows.length, JOBS_PAGE_SIZE);
  const page = clampPage(searchParams.get("page"), pageCount);
  return {
    metaTitle: "Jobs — matchwire",
    tab,
    owner,
    facet,
    counts,
    totalCount: LEDGER.length,
    page,
    pageCount,
    summary: { total: tabRows.length, from: 1, to: tabRows.length },
    rows: tabRows.map((row) => ({
      jobId: row.jobId,
      title: row.title,
      published: row.published,
      displayState: row.requisitionState,
      stages: [],
      lastActivityAt: null,
      owners: row.owners.map((o) => ({ name: o.name, avatarUrl: null })),
      convertedCount: row.convertedCount,
      latestHireStartDate: null,
      hasPendingDecisions: false,
      assigneeOnly: false,
      viewerIsAssignee: false,
      week: null,
    })),
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let currentSearch = "";

function Host() {
  const loaderData = useLoaderData() as Route.ComponentProps["loaderData"];
  currentSearch = useLocation().search;
  return <JobsPage {...({ loaderData, params: {} } as unknown as Route.ComponentProps)} />;
}

async function mount(initialUrl = "/jobs"): Promise<void> {
  const router = createMemoryRouter(
    [
      {
        path: "/jobs",
        loader: ({ request }) => loaderFor(request),
        Component: Host,
      },
      { path: "/jobs/:jobId", Component: () => null },
      { path: "/jobs/new", Component: () => null },
    ],
    { initialEntries: [initialUrl] },
  );
  host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    root = createRoot(host as HTMLDivElement);
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function byTestId(testId: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testId}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`missing testid: ${testId}`);
  return found;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
  });
}

it("toggles owner=me and mirrors the URL in aria-pressed", async () => {
  await mount("/jobs");
  const toggle = byTestId("jobs-owner-mine");
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(document.body.textContent).toContain("Another job");

  await click(toggle);
  expect(currentSearch).toBe("?owner=me");
  expect(byTestId("jobs-owner-mine").getAttribute("aria-pressed")).toBe("true");
  expect(document.body.textContent).toContain("My job");
  expect(document.body.textContent).not.toContain("Another job");

  await click(byTestId("jobs-owner-mine"));
  expect(currentSearch).toBe("");
  expect(byTestId("jobs-owner-mine").getAttribute("aria-pressed")).toBe("false");
  expect(document.body.textContent).toContain("Another job");
});

it("synchronizes the self option with the toggle and clears it for all owners", async () => {
  await mount("/jobs");
  const select = byTestId("jobs-owner-select") as unknown as HTMLSelectElement;
  await act(async () => {
    select.value = "me";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(currentSearch).toBe("?owner=me");
  expect(byTestId("jobs-owner-mine").getAttribute("aria-pressed")).toBe("true");
  expect((byTestId("jobs-owner-select") as unknown as HTMLSelectElement).value).toBe("me");

  const again = byTestId("jobs-owner-select") as unknown as HTMLSelectElement;
  await act(async () => {
    again.value = "";
    again.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(currentSearch).toBe("");
  expect(byTestId("jobs-owner-mine").getAttribute("aria-pressed")).toBe("false");
});

it("filters by colleague personId without pressing the self toggle", async () => {
  await mount("/jobs");
  const select = byTestId("jobs-owner-select") as unknown as HTMLSelectElement;
  await act(async () => {
    select.value = OTHER;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(currentSearch).toBe(`?owner=${OTHER}`);
  expect(byTestId("jobs-owner-mine").getAttribute("aria-pressed")).toBe("false");
  expect(document.body.textContent).toContain("Another job");
  expect(document.body.textContent).not.toContain("My job");
});

it("preserves legacy mine selection while canonicalizing owner on tab change", async () => {
  await mount("/jobs?filter=mine");
  expect(byTestId("jobs-owner-mine").getAttribute("aria-pressed")).toBe("true");
  expect(document.body.textContent).not.toContain("Another job");

  // The tabs are links: a click navigates.
  await act(async () => {
    byTestId("jobs-tab-draft").click();
  });
  expect(currentSearch).toBe("?tab=draft&owner=me");
  expect(byTestId("jobs-owner-mine").getAttribute("aria-pressed")).toBe("true");
});
