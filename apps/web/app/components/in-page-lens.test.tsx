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
import { inPageMoveOptions, useInPageTabMove } from "../lib/in-page-move";
import { InPageLens } from "./in-page-lens";
import { PANEL_LATENCY_BUDGET_MS } from "./panel-latency";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TABS = new Set(["open", "draft", "closed"]);
/** A total resolver, the `LinkTabs` faces' shape: every destination names a tab, the default included. */
const resolveTab = (search: string): string => {
  const requested = new URLSearchParams(search).get("tab");
  return requested !== null && TABS.has(requested) ? requested : "open";
};

let container: HTMLDivElement;
let root: Root;
let navigateTo: NavigateFunction | undefined;
let resolveRead: (() => void) | undefined;

function Page() {
  navigateTo = useNavigate();
  const move = useInPageTabMove(resolveTab);
  return (
    <InPageLens move={move} data-testid="jobs-lens">
      <ul data-testid="list">
        <li>row</li>
      </ul>
    </InPageLens>
  );
}

async function mount(): Promise<void> {
  const router = createMemoryRouter(
    [
      {
        path: "/jobs",
        Component: Page,
        loader: ({ request }) => {
          const url = new URL(request.url);
          // The initial read answers; every later read hangs until the test releases it.
          if (url.search === "") return { tab: "open" };
          return new Promise<{ tab: string }>((resolve) => {
            resolveRead = () => resolve({ tab: resolveTab(url.search) });
          });
        },
      },
    ],
    { initialEntries: ["/jobs"] },
  );
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
  expect(container.querySelector('[data-testid="jobs-lens"]')).not.toBeNull();
}

function lens(): HTMLElement {
  const element = container.querySelector<HTMLElement>('[data-testid="jobs-lens"]');
  if (element === null) throw new Error("lens missing");
  return element;
}

function pendingCount(): number {
  return container.querySelectorAll('[data-testid="tab-pending"]').length;
}

describe("InPageLens", () => {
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
    resolveRead = undefined;
    vi.useRealTimers();
  });

  it("retains busy content and shows tab-pending at 200ms but not 199ms, clearing both on loader completion", async () => {
    await mount();
    expect(lens().getAttribute("aria-busy")).toBe("false");
    // At rest the container adds one attribute and no class of its own: the
    // seat carries the positioning, so the box is not `relative` (a positioned
    // box composited in one scene and moved its VRT baseline).
    expect(lens().classList.contains("relative")).toBe(false);
    expect(pendingCount()).toBe(0);

    await act(async () => {
      navigateTo?.("/jobs?tab=draft", inPageMoveOptions());
    });
    expect(lens().getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector('[data-testid="list"]')).not.toBeNull();
    expect(pendingCount()).toBe(0);

    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    });
    expect(pendingCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(pendingCount()).toBe(1);
    // The face sits first in the container, over the list that is still drawn.
    expect(lens().firstElementChild?.getAttribute("data-testid")).toBe("tab-pending");
    expect(container.querySelector('[data-testid="list"]')).not.toBeNull();
    // The seat (D-242): zero height, in flow, sticky under the shell's header
    // (its measured bottom edge; the fallback 48px here, where no header is
    // mounted), with the one `Spinner` paragraph laid over its top-right corner.
    const seat = lens().firstElementChild as HTMLElement;
    expect(seat.tagName).toBe("DIV");
    for (const token of ["sticky", "top-(--in-page-seat-top)", "z-10", "h-0"]) {
      expect(seat.classList.contains(token)).toBe(true);
    }
    expect(seat.style.getPropertyValue("--in-page-seat-top")).toBe("48px");
    expect(seat.children).toHaveLength(1);
    const face = seat.firstElementChild as HTMLElement;
    expect(face.tagName).toBe("P");
    for (const token of ["absolute", "top-0", "right-0", "m-0"]) {
      expect(face.classList.contains(token)).toBe(true);
    }
    expect(face.querySelectorAll(".animate-spin")).toHaveLength(1);

    await act(async () => {
      resolveRead?.();
    });
    expect(lens().getAttribute("aria-busy")).toBe("false");
    expect(pendingCount()).toBe(0);
  });

  it("marks the same container busy for page-only navigation resolving to the current tab", async () => {
    await mount();
    await act(async () => {
      navigateTo?.("/jobs?page=2", inPageMoveOptions());
    });
    expect(lens().getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS);
    });
    expect(pendingCount()).toBe(1);
    await act(async () => {
      resolveRead?.();
    });
    expect(lens().getAttribute("aria-busy")).toBe("false");
    expect(pendingCount()).toBe(0);
  });

  it("never renders tab-pending for navigation within budget", async () => {
    await mount();
    await act(async () => {
      navigateTo?.("/jobs?tab=closed", inPageMoveOptions());
    });
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 50);
    });
    expect(pendingCount()).toBe(0);
    await act(async () => {
      resolveRead?.();
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(pendingCount()).toBe(0);
    expect(lens().getAttribute("aria-busy")).toBe("false");
  });

  it("leaves aria-busy false without a local indicator on unmarked navigation", async () => {
    await mount();
    await act(async () => {
      navigateTo?.("/jobs?tab=draft");
    });
    expect(lens().getAttribute("aria-busy")).toBe("false");
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(pendingCount()).toBe(0);
    await act(async () => {
      resolveRead?.();
    });
    expect(lens().getAttribute("aria-busy")).toBe("false");
  });
});
