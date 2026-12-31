// @vitest-environment jsdom
import type {
  EmployerAsks,
  EmployerFlow,
  EmployerFlowStage,
  EmployerReportEvents,
  EmployerTrend,
} from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  createRoutesStub,
  data,
  RouterProvider,
  useActionData,
  useLoaderData,
} from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { EmployerReportPageData } from "../employer-report.server";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaEmployerReport from "../locales/ja/employerReport.json";
import type { Route } from "./+types/report";
import ReportPage from "./report";
import { unpressable } from "../testing/unpressable";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

/**
 * The fragment table of the build under test: empty, as the file is in a
 * build without a module, or holding a fake fragment at the market section's
 * point, as a build pointed at a module answers it.
 */
const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** The rail's answers the fake fragment was handed as `saved`, in render order. */
const handedSaved: unknown[] = [];

/** Whether the rail carried a send, as the fake fragment was handed it in `busy`, in render order. */
const handedBusy: boolean[] = [];

/** A fake fragment at the market section's point: one button that puts its own intent on the page's path. */
function MarketAsideFragment({
  busy,
  submit,
  saved,
}: {
  busy: boolean;
  submit: (formData: FormData) => boolean;
  saved: unknown;
}) {
  handedSaved.push(saved);
  handedBusy.push(busy);
  return (
    <button
      type="button"
      data-testid="test-ee-submit"
      onClick={() => {
        const formData = new FormData();
        formData.set("_action", "test-ee-intent");
        submit(formData);
      }}
    />
  );
}

const NOW = new Date("2026-07-14T12:00:00Z");
const WINDOW_START = new Date("2026-06-15T00:00:00Z");
const JOB_A = "11111111-1111-4111-8111-111111111111";

function stage(
  name: EmployerFlowStage["stage"],
  count: number | null,
  rate: number | null = null,
): EmployerFlowStage {
  return { stage: name, measurable: count !== null, count, rateFromPrevious: rate };
}

const STAGES: EmployerFlowStage[] = [
  stage("considered", null),
  stage("interested", 9),
  stage("replied", 5, 56),
  stage("applied", 4, 80),
  stage("interviewing", 2, 50),
  stage("offered", 0, 0),
];

const FLOW: EmployerFlow = {
  window: "m1",
  windowStart: WINDOW_START,
  generatedAt: NOW,
  jobs: [{ jobId: JOB_A, cohortSize: 9, stages: STAGES }],
  total: { cohortSize: 9, stages: STAGES },
};

const QUIET_TREND: EmployerTrend = { granularity: "week", measurable: false, points: [] };
const EVENTS: EmployerReportEvents = { items: [], totalCount: 1 };

const ASKS: EmployerAsks = {
  items: [
    {
      rule: "tell_unwritten",
      kind: "fact",
      jobId: JOB_A,
      source: { type: "event", kind: "interested", occurredAt: new Date("2026-07-09T00:00:00Z") },
      input: { kind: "tell", jobId: JOB_A },
      refKey: "",
    },
  ],
};

function loaderData(withAside = false): LoaderData {
  const base: EmployerReportPageData & { metaTitle: string } = {
    metaTitle: "Report",
    window: "m1",
    timeZone: "UTC",
    options: [{ jobId: JOB_A, title: "Site Reliability Engineer" }],
    selectedJobIds: [JOB_A],
    market: {
      jobs: [{ jobId: JOB_A, fit: 34, new7d: 5, bands: { below: 9, within: 14, above: 11 } }],
      union: null,
    },
    flow: FLOW,
    trend: QUIET_TREND,
    events: EVENTS,
    highlight: null,
    asks: ASKS,
    dayOne: null,
  };
  // What a module's `load` answered for the point — JSON the page does not read.
  return (withAside ? { ...base, "report.market-aside": { marker: "x" } } : base) as LoaderData;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
/** Navigation submissions land here (the have/viewed proof) — fetchers do not. */
let navigationPostCount: number;

function Host() {
  const data_ = useLoaderData() as LoaderData;
  const actionData = useActionData();
  if (actionData !== undefined) navigationPostCount += 1;
  return <ReportPage {...({ loaderData: data_, actionData } as unknown as Route.ComponentProps)} />;
}

async function mount(withAside = false): Promise<void> {
  received = [];
  responses = [];
  navigationPostCount = 0;
  handedSaved.length = 0;
  handedBusy.length = 0;
  table.components = withAside ? { "report.market-aside": MarketAsideFragment } : {};
  router = createMemoryRouter(
    [
      {
        path: "/report",
        loader: (): LoaderData => loaderData(withAside),
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return responses.shift() ?? { ok: true };
        },
        HydrateFallback: () => null,
        Component: Host,
      },
    ],
    { initialEntries: ["/report"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
        <Toaster />
      </I18nextProvider>,
    );
  });
  // The initial loader resolves asynchronously; settle before interacting.
  await flush();
}

afterEach(async () => {
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  act(() => {
    root.unmount();
  });
  container.remove();
});

/** Let the router process a response/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
  });
}

function toasts(text: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => node.textContent?.includes(text) === true,
  );
}

it("submits none and later via fetcher without navigation and shows one toast each (AC5)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  responses.push({ ok: true, intent: "ask-respond", response: "none" });
  await click("report-ask-none-tell_unwritten");
  await flush();
  expect(received[0]).toEqual({
    _action: "ask-respond",
    rule: "tell_unwritten",
    jobId: JOB_A,
    refKey: "",
    response: "none",
  });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(navigationPostCount).toBe(0);
  expect(toasts(jaEmployerReport.next.noneNote)).toHaveLength(1);

  // The later note rides the same ask dedupeKey: one seat, one toast.
  responses.push({ ok: true, intent: "ask-respond", response: "later" });
  await click("report-ask-later-tell_unwritten");
  await flush();
  expect(toasts(jaEmployerReport.next.laterNote)).toHaveLength(1);
  expect(toasts(jaEmployerReport.next.noneNote)).toHaveLength(0);
});

it("submits the embedded fragment via fetcher without navigation and returns saved to the fragment without a page toast", async () => {
  await mount(true);
  const locationKey = router.state.location.key;

  const answer = { ok: true, intent: "test-ee-intent" };
  responses.push(answer);
  await click("test-ee-submit");
  await flush();
  expect(received[0]).toEqual({ _action: "test-ee-intent" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(navigationPostCount).toBe(0);
  // The rail's answer reaches the fragment by the page's `saved`, as the
  // same object the action returned; the page itself toasts nothing for it.
  expect(handedSaved.at(-1)).toEqual(answer);
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("shows typed 400 responses from embedded submissions in report-error without a toast", async () => {
  await mount(true);

  responses.push(data({ error: "Invalid submission." }, { status: 400 }));
  await click("test-ee-submit");
  await flush();

  expect(byTestId("report-error").textContent).toBe("Invalid submission.");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(handedSaved.at(-1)).toEqual({ error: "Invalid submission." });
});

it("shows typed 400 server text in the report-error banner without a toast (AC5)", async () => {
  await mount();

  responses.push(data({ error: "Invalid submission." }, { status: 400 }));
  await click("report-ask-later-tell_unwritten");
  await flush();

  expect(byTestId("report-error").textContent).toBe("Invalid submission.");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("the have action bypasses the rail and submits through navigation (AC5)", async () => {
  await mount();

  // A pre-navigation response the router treats as data (no real redirect in
  // jsdom): the actionData delivery proves the NAVIGATION leg carried it.
  responses.push({ ok: true, intent: "ask-respond", response: "have" });
  await click("report-ask-have-tell_unwritten");
  await flush();
  expect(received[0]).toMatchObject({ _action: "ask-respond", response: "have" });
  expect(navigationPostCount).toBeGreaterThan(0);
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("repeated presses send once, spin only the pressed negative action, disable later and leave have enabled (AC5, D-363)", async () => {
  await mount();
  let resolveResponse!: (value: unknown) => void;
  responses.push(
    new Promise((resolve) => {
      resolveResponse = resolve;
    }),
  );

  await click("report-ask-none-tell_unwritten");
  const none = byTestId("report-ask-none-tell_unwritten") as HTMLButtonElement;
  const later = byTestId("report-ask-later-tell_unwritten") as HTMLButtonElement;
  expect(unpressable(none)).toBe(true);
  expect(none.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(later)).toBe(true);
  expect(later.getAttribute("aria-busy")).toBeNull();
  // “Yes” leaves as a document navigation the rail never drops.
  expect(unpressable(byTestId("report-ask-have-tell_unwritten") as HTMLButtonElement)).toBe(false);
  await click("report-ask-none-tell_unwritten");
  expect(received).toHaveLength(1);

  resolveResponse({ ok: true, intent: "ask-respond", response: "none" });
  await flush();
  expect(received).toHaveLength(1);
  expect(toasts(jaEmployerReport.next.noneNote)).toHaveLength(1);
});

it("the inserted fragment receives busy during both the negative answer and its own submission and false after each response (D-363)", async () => {
  await mount(true);
  expect(handedBusy.at(-1)).toBe(false);
  for (const testId of ["report-ask-none-tell_unwritten", "test-ee-submit"]) {
    let resolveResponse!: (value: unknown) => void;
    responses.push(
      new Promise((resolve) => {
        resolveResponse = resolve;
      }),
    );

    await click(testId);
    expect(handedBusy.at(-1)).toBe(true);

    resolveResponse({ ok: true });
    await flush();
    expect(handedBusy.at(-1)).toBe(false);
  }
});

it("shows the same 400 banner from actionData alone without JavaScript (AC5)", () => {
  const Stub = createRoutesStub([
    {
      path: "/report",
      Component: () => (
        <ReportPage
          {...({
            loaderData: loaderData(),
            actionData: { error: "Invalid submission." },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/report"]} />
    </I18nextProvider>,
  );
  expect(markup).toContain('data-testid="report-error"');
  expect(markup).toContain("Invalid submission.");
});
