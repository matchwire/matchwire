// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createMemoryRouter,
  type NavigateFunction,
  RouterProvider,
  useNavigate,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PANEL_LATENCY_BUDGET_MS } from "../components/panel-latency";
import {
  IN_PAGE_MOVE_STATE_KEY,
  type InPageTabMove,
  inPageMoveLinkProps,
  inPageMoveOptions,
  isInPageMove,
  useInPageTabMove,
} from "./in-page-move";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe("isInPageMove / inPageMoveOptions", () => {
  it("accepts only mwInPageMove: true and rejects unrelated, false or absent flags", () => {
    expect(isInPageMove(inPageMoveOptions().state)).toBe(true);
    expect(isInPageMove({ [IN_PAGE_MOVE_STATE_KEY]: true, other: 1 })).toBe(true);
    expect(isInPageMove({ [IN_PAGE_MOVE_STATE_KEY]: false })).toBe(false);
    expect(isInPageMove({ [IN_PAGE_MOVE_STATE_KEY]: "true" })).toBe(false);
    expect(isInPageMove({ mwPanelInvalid: true })).toBe(false);
    expect(isInPageMove(undefined)).toBe(false);
    expect(isInPageMove(null)).toBe(false);
    expect(isInPageMove("mwInPageMove")).toBe(false);
  });

  it("matches Link props to navigate options and recognizes the state marker", () => {
    const props = inPageMoveLinkProps();
    expect(props).toEqual({ state: { mwInPageMove: true }, preventScrollReset: true });
    expect(props).toEqual(inPageMoveOptions());
    expect(isInPageMove(props.state)).toBe(true);
  });
});

const KINDS = new Set(["advance", "schedule", "log"]);
const resolveTab = (search: string): string | null => {
  const requested = new URLSearchParams(search).get("tab");
  return requested !== null && KINDS.has(requested) ? requested : null;
};

let container: HTMLDivElement;
let root: Root;
let navigateTo: NavigateFunction | undefined;
let latest: InPageTabMove | undefined;
let resolveRead: (() => void) | undefined;

function Page() {
  navigateTo = useNavigate();
  latest = useInPageTabMove(resolveTab);
  return <p data-testid="page">{latest.pendingTab ?? "-"}</p>;
}

async function mount(): Promise<void> {
  const router = createMemoryRouter(
    [
      {
        path: "/org/decisions",
        Component: Page,
        loader: ({ request }) => {
          const url = new URL(request.url);
          if (url.searchParams.get("tab") === null) return { tab: null };
          return new Promise<{ tab: string }>((resolve) => {
            resolveRead = () => resolve({ tab: url.searchParams.get("tab") ?? "" });
          });
        },
      },
      {
        path: "/org/decisions/:kind/:ref",
        Component: Page,
        loader: () =>
          new Promise<{ tab: string }>((resolve) => {
            resolveRead = () => resolve({ tab: "" });
          }),
      },
    ],
    { initialEntries: ["/org/decisions"] },
  );
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
  expect(container.querySelector('[data-testid="page"]')).not.toBeNull();
}

describe("useInPageTabMove", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    navigateTo = undefined;
    latest = undefined;
    resolveRead = undefined;
    vi.useRealTimers();
  });

  it("marks pendingTab busy, sets overdue at 200ms but not 199ms and resets on load", async () => {
    await mount();
    expect(latest).toEqual({ pendingTab: null, busy: false, overdue: false });

    await act(async () => {
      navigateTo?.("/org/decisions?tab=log", inPageMoveOptions());
    });
    expect(latest).toEqual({ pendingTab: "log", busy: true, overdue: false });

    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    });
    expect(latest?.overdue).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(latest).toEqual({ pendingTab: "log", busy: true, overdue: true });

    await act(async () => {
      resolveRead?.();
    });
    expect(latest).toEqual({ pendingTab: null, busy: false, overdue: false });
  });

  it("never marks a timely switch overdue", async () => {
    await mount();
    await act(async () => {
      navigateTo?.("/org/decisions?tab=advance", inPageMoveOptions());
    });
    expect(latest?.busy).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 50);
    });
    await act(async () => {
      resolveRead?.();
    });
    expect(latest).toEqual({ pendingTab: null, busy: false, overdue: false });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(latest?.overdue).toBe(false);
  });

  it("uses the overlay instead of local pending state on a marked pathname change", async () => {
    await mount();
    await act(async () => {
      navigateTo?.("/org/decisions/advance/ref-1?tab=log", inPageMoveOptions());
    });
    expect(latest).toEqual({ pendingTab: null, busy: false, overdue: false });
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS + 50);
    });
    expect(latest?.overdue).toBe(false);
    await act(async () => {
      resolveRead?.();
    });
    expect(latest).toEqual({ pendingTab: null, busy: false, overdue: false });
  });

  it("omits local pending state for unmarked moves and unknown marked tabs", async () => {
    await mount();
    await act(async () => {
      navigateTo?.("/org/decisions?tab=log");
    });
    expect(latest).toEqual({ pendingTab: null, busy: false, overdue: false });
    await act(async () => {
      resolveRead?.();
    });
    await act(async () => {
      navigateTo?.("/org/decisions?tab=nonsense", inPageMoveOptions());
    });
    expect(latest).toEqual({ pendingTab: null, busy: false, overdue: false });
  });
});
