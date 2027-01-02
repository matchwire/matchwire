// @vitest-environment jsdom
import { randomUUID } from "node:crypto";
import { EVALUATION_REQUEST_ITEMS_MAX } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, createRoutesStub, RouterProvider, useLoaderData } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/pool-detail";
import PoolDetailPage from "./pool-detail";

// Show “{selected} selected” only while the selection has rows.
declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const POOL_ID = "00000000-0000-4000-8000-000000000021";
const ALPHA = "00000000-0000-4000-8000-000000000031";
const BETA = "00000000-0000-4000-8000-000000000032";

const member = (personId: string, name: string) => ({
  personId,
  addedAt: "2026-01-21T00:00:00.000Z",
  card: { name, skills: ["TypeScript"] },
  evaluation: null,
});

/** The loader's answer, with or without a job to ask evaluations on. */
function loaderData(withJob: boolean) {
  const counts = {
    members: 2,
    unevaluated: 2,
    evaluated: 0,
    considering: 0,
    inContact: 0,
    decisionPending: 0,
  };
  return {
    metaTitle: "x",
    pool: { id: POOL_ID, kind: "pool", name: "Infrastructure pool", aggregates: counts },
    members: [member(ALPHA, "Candidate Alpha One"), member(BETA, "Candidate Beta Two")],
    page: 1,
    pageSize: 50,
    total: counts.members,
    evaluations: {},
    filter: "all",
    filterCounts: {
      all: 2,
      unevaluated: 2,
      evaluated: 0,
      considering: 0,
      in_contact: 0,
      decision_pending: 0,
    },
    requestForm: {
      members: [{ personId: ALPHA, name: "Taro Reviewer" }],
      jobs: withJob ? [{ jobId: "00000000-0000-4000-8000-000000000041", title: "SRE" }] : [],
    },
    openRequests: {},
    progressChips: {},
  };
}

let withJob = true;
let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function PageHarness() {
  const data = useLoaderData();
  return (
    <PoolDetailPage
      {...({ loaderData: data, params: { poolId: POOL_ID } } as unknown as Route.ComponentProps)}
    />
  );
}

async function mount(initialUrl = `/pools/${POOL_ID}`): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/pools/:poolId",
        Component: PageHarness,
        loader: () => loaderData(withJob),
        action: () => ({ ok: true }),
      },
    ],
    { initialEntries: [initialUrl] },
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
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  withJob = true;
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const click = async (testId: string): Promise<void> => {
  await act(async () => {
    byTestId(testId)?.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

/** Every disabled button inside the band — the SAFE-07 pin wants none. */
const disabledInBand = (): number =>
  byTestId("bulk-bar")?.querySelectorAll("button:disabled").length ?? 0;

describe("bulk actions appear only with a selection (D-198)", () => {
  it("replaces the hint with enabled actions on selection and restores it and closes the request card on final deselection", async () => {
    await mount();
    expect(byTestId("bulk-bar")).toBeNull();
    expect(byTestId("bulk-request-toggle")).toBeNull();
    expect(byTestId("bulk-clear")).toBeNull();
    expect(byTestId("bulk-hint")?.textContent).toBe("行を選ぶと、まとめて評価を頼めます。");
    expect(byTestId("bulk-hint")?.querySelector("button")).toBeNull();

    await click(`member-select-${ALPHA}`);
    expect(byTestId("bulk-hint")).toBeNull();
    expect(byTestId("bulk-count")?.textContent).toBe("選択中1人");
    expect(disabledInBand()).toBe(0);
    expect(byTestId("bulk-request-toggle")).not.toBeNull();
    expect(byTestId("bulk-clear")).not.toBeNull();
    expect(router.state.location.search).toBe(`?selected=${ALPHA}`);

    // The request card opens under the band…
    await click("bulk-request-toggle");
    expect(byTestId("request-evaluation-form")).not.toBeNull();

    // …and folds with the band when the last check comes off.
    await click(`member-select-${ALPHA}`);
    expect(byTestId("bulk-bar")).toBeNull();
    expect(byTestId("request-evaluation-form")).toBeNull();
    expect(byTestId("bulk-hint")?.textContent).toBe("行を選ぶと、まとめて評価を頼めます。");
    expect(router.state.location.search).toBe("");

    // Re-selecting does not reopen the folded card by itself.
    await click(`member-select-${BETA}`);
    expect(byTestId("bulk-count")?.textContent).toBe("選択中1人");
    expect(byTestId("request-evaluation-form")).toBeNull();
  });

  it("keeps selections from other pages and allows deselection at the request limit", async () => {
    const ids = Array.from({ length: EVALUATION_REQUEST_ITEMS_MAX - 1 }, () => randomUUID());
    await mount(`/pools/${POOL_ID}?selected=${ids.join("&selected=")}`);
    const checked = byTestId(`member-select-${ALPHA}`);
    const other = byTestId(`member-select-${BETA}`);
    await click(`member-select-${ALPHA}`);
    expect(new URLSearchParams(router.state.location.search).getAll("selected")).toEqual([
      ...ids,
      ALPHA,
    ]);
    expect(checked?.matches(":checked:enabled")).toBe(true);
    expect(other?.matches(":disabled")).toBe(true);
    expect(byTestId("bulk-max-note")?.textContent).toContain(String(EVALUATION_REQUEST_ITEMS_MAX));
    await click(`member-select-${ALPHA}`);
    expect(other?.matches(":enabled")).toBe(true);
    expect(byTestId("bulk-max-note")).toBeNull();
  });

  it("restores the hint and removes selected from the URL when clearing the selection", async () => {
    await mount(`/pools/${POOL_ID}?selected=${ALPHA}&selected=${BETA}`);
    // A `?selected=` landing paints the band from the first render.
    expect(byTestId("bulk-count")?.textContent).toBe("選択中2人");
    expect(disabledInBand()).toBe(0);

    await click("bulk-clear");
    expect(byTestId("bulk-bar")).toBeNull();
    expect(byTestId("bulk-hint")).not.toBeNull();
    expect(router.state.location.search).toBe("");
  });

  it("shows only the reason without jobs and adds only a clear action when people are selected", async () => {
    withJob = false;
    await mount();
    expect(byTestId("bulk-bar")).toBeNull();
    expect(byTestId("bulk-hint")?.textContent).toBe("評価を頼める求人がまだありません。");

    await click(`member-select-${ALPHA}`);
    expect(byTestId("bulk-count")?.textContent).toBe("選択中1人");
    expect(byTestId("bulk-request-toggle")).toBeNull();
    expect(byTestId("bulk-no-job")?.textContent).toBe("評価を頼める求人がまだありません。");
    expect(byTestId("bulk-clear")).not.toBeNull();
    expect(disabledInBand()).toBe(0);
  });
});

describe("renders the selection bar from ?selected= in the initial server HTML", () => {
  const render = (url: string): string => {
    const data = loaderData(true);
    const Stub = createRoutesStub([
      {
        path: "/pools/:poolId",
        Component: () => (
          <PoolDetailPage
            {...({
              loaderData: data,
              params: { poolId: POOL_ID },
            } as unknown as Route.ComponentProps)}
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={[url]} />
      </I18nextProvider>,
    );
  };

  it("shows the bar and count on direct entry with one selection and only a hint without selections", () => {
    const selected = render(`/pools/${POOL_ID}?selected=${ALPHA}`);
    expect(selected).toContain('data-testid="bulk-bar"');
    expect(selected).toContain("選択中1人");
    expect(selected).not.toContain('data-testid="bulk-hint"');

    const bare = render(`/pools/${POOL_ID}`);
    expect(bare).toContain('data-testid="bulk-hint"');
    expect(bare).not.toContain('data-testid="bulk-bar"');
    expect(bare).not.toContain('data-testid="bulk-request-toggle"');
    expect(bare).not.toContain('data-testid="bulk-clear"');
  });
});
