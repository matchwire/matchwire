// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, type NavigateFunction, useLocation, useNavigate } from "react-router";
import { RouterProvider } from "react-router/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { inPageMoveOptions } from "../lib/in-page-move";
import { LandingFocus, landingOptions } from "./landing-focus";
import {
  NAV_PROGRESS_DELAY_MS,
  NAV_PROGRESS_FADE_MS,
  NavigationProgress,
} from "./navigation-progress";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let navigateTo: NavigateFunction | undefined;
/** How many `?tab=` reads answer before the next one hangs. */
let answeredTabReads = 0;

function Page() {
  navigateTo = useNavigate();
  return <p data-testid="page">decisions</p>;
}

function Layout() {
  return (
    <>
      <NavigationProgress />
      <Page />
    </>
  );
}

async function mount(): Promise<void> {
  const router = createMemoryRouter(
    [
      {
        path: "/org/decisions",
        Component: Layout,
        loader: ({ request }) => {
          const url = new URL(request.url);
          // The initial read answers; a `?tab=` read hangs once the answered
          // budget is spent.
          if (url.searchParams.get("tab") === null) return { tab: null };
          if (answeredTabReads > 0) {
            answeredTabReads -= 1;
            return { tab: url.searchParams.get("tab") };
          }
          return new Promise<never>(() => {});
        },
      },
      { path: "/jobs", Component: Layout, loader: () => ({}) },
    ],
    { initialEntries: ["/org/decisions"] },
  );
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
  expect(container.querySelector('[data-testid="page"]')).not.toBeNull();
}

function scrimCount(): number {
  return container.querySelectorAll('[data-testid="navigation-progress"]').length;
}

describe("NavigationProgress with in-page markers", () => {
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
    answeredTabReads = 0;
    vi.useRealTimers();
  });

  it("shows no overlay after 160ms for inPageMoveOptions() tab navigation with a pending loader", async () => {
    await mount();
    await act(async () => {
      navigateTo?.("/org/decisions?tab=log", inPageMoveOptions());
    });
    await act(async () => {
      vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS + 10);
    });
    expect(scrimCount()).toBe(0);
    // Well past any grace: still no scrim while the read is in flight.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(scrimCount()).toBe(0);
  });

  it("shows no overlay at 149ms and one at 150ms for the same unmarked tab navigation", async () => {
    await mount();
    await act(async () => {
      navigateTo?.("/org/decisions?tab=log");
    });
    await act(async () => {
      vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS - 1);
    });
    expect(scrimCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(scrimCount()).toBe(1);
  });

  it("shows the overlay on popstate from another route to marked history without local progress UI", async () => {
    await mount();
    answeredTabReads = 1;
    await act(async () => {
      navigateTo?.("/org/decisions?tab=log", inPageMoveOptions());
    });
    await act(async () => {
      navigateTo?.("/jobs");
    });
    expect(scrimCount()).toBe(0);
    // Back into the marked entry: its `?tab=` read now hangs.
    await act(async () => {
      navigateTo?.(-1);
    });
    await act(async () => {
      vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS + 10);
    });
    expect(scrimCount()).toBe(1);
  });
});

describe("NavigationProgress around a landing", () => {
  const READ_MS = NAV_PROGRESS_DELAY_MS + 50;
  /** Every element that took focus since the move started, by id or test id. */
  let focused: string[] = [];
  /** Fires the scrim's delay timer from inside the landing's commit. */
  let fireDelayInCommit: (() => void) | undefined;

  const nameOf = (element: Element | null) => element?.id || element?.getAttribute("data-testid");
  const recordFocus = (event: FocusEvent) => {
    focused.push(nameOf(event.target as Element) ?? "unnamed");
  };
  const byId = (id: string) => document.getElementById(id) as HTMLElement;
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  function List() {
    navigateTo = useNavigate();
    const location = useLocation();
    const landed = location.search !== "" || location.hash !== "";
    useLayoutEffect(() => {
      if (landed) fireDelayInCommit?.();
    }, [landed]);
    return (
      <>
        <input id="kept" />
        {landed ? (
          <>
            <button id="tab" type="button">
              tab
            </button>
            <input id="search" />
          </>
        ) : null}
      </>
    );
  }

  async function mountList(): Promise<void> {
    const router = createMemoryRouter(
      [
        {
          path: "/",
          Component: () => (
            <>
              <NavigationProgress />
              <List />
              <LandingFocus />
            </>
          ),
          loader: ({ request }) =>
            new URL(request.url).search === ""
              ? null
              : new Promise((resolve) => setTimeout(() => resolve(null), READ_MS)),
        },
      ],
      { initialEntries: ["/"] },
    );
    await act(async () => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <RouterProvider router={router} />
        </I18nextProvider>,
      );
    });
  }

  /** Starts the marked move. Its read answers after `READ_MS`. */
  async function startMove(): Promise<void> {
    focused = [];
    await act(async () => {
      navigateTo?.("/?tab=invites", landingOptions("tab"));
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    document.addEventListener("focusin", recordFocus);
  });
  afterEach(async () => {
    document.removeEventListener("focusin", recordFocus);
    await act(async () => {
      root.unmount();
    });
    container.remove();
    navigateTo = undefined;
    fireDelayInCommit = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("draws nothing and leaves focus where a person puts it when the delay fires inside the landing's commit", async () => {
    await mountList();
    // Hold the 150ms callback back, so that the landing's commit fires it.
    const schedule = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== NAV_PROGRESS_DELAY_MS) return schedule(run, ms);
      fireDelayInCommit = () => {
        fireDelayInCommit = undefined;
        run();
      };
      return schedule(() => {}, ms);
    }) as typeof setTimeout);
    await startMove();
    await pass(READ_MS);
    expect(fireDelayInCommit).toBeUndefined();
    expect(focused).toEqual(["tab"]);
    expect(scrimCount()).toBe(0);
    act(() => byId("search").focus());
    await pass(NAV_PROGRESS_FADE_MS);
    expect(nameOf(document.activeElement)).toBe("search");
  });

  it("draws nothing when the delay and the end of the move reach the same render, and still shows the next scrim", async () => {
    await mountList();
    await startMove();
    await act(async () => {
      // The delay's update waits for its render; a move that settles at once
      // joins it there.
      vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS);
      navigateTo?.("/#invites", { ...landingOptions("tab"), flushSync: true });
    });
    expect(focused).toEqual(["tab"]);
    expect(scrimCount()).toBe(0);
    await act(async () => {
      navigateTo?.("/?tab=members");
    });
    await pass(NAV_PROGRESS_DELAY_MS);
    expect(scrimCount()).toBe(1);
  });

  it("gives focus back to the element that held it before a drawn scrim", async () => {
    await mountList();
    act(() => byId("kept").focus());
    await startMove();
    await pass(NAV_PROGRESS_DELAY_MS);
    expect(nameOf(document.activeElement)).toBe("navigation-progress");
    await pass(READ_MS - NAV_PROGRESS_DELAY_MS);
    expect(scrimCount()).toBe(1);
    expect(nameOf(document.activeElement)).toBe("tab");
    await pass(NAV_PROGRESS_FADE_MS);
    expect(scrimCount()).toBe(0);
    expect(nameOf(document.activeElement)).toBe("kept");
  });
});
