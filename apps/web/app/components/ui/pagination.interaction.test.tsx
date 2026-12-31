// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { isInPageMove } from "../../lib/in-page-move";
import { NAV_PROGRESS_DELAY_MS, NavigationProgress } from "../navigation-progress";
import { renderJa } from "./i18n.test-helper";
import { Pagination } from "./pagination";

/**
 * Link mode across a real page turn: `preventScrollReset` reaches the router's
 * navigation, so the root's ScrollRestoration leaves the viewport alone only
 * when the pager asked for it (the job's ended lens); every other pager keeps
 * the router's scroll to the top.
 */

const PATH = "/candidates";

let container: HTMLElement;
let root: Root;

async function mount(
  preventScrollReset: boolean,
  options: { inPageMove?: boolean; hangReads?: boolean } = {},
): Promise<ReturnType<typeof createMemoryRouter>> {
  const router = createMemoryRouter(
    [
      {
        path: PATH,
        Component: () => (
          <>
            <NavigationProgress />
            <Pagination
              page={2}
              pageCount={3}
              hrefFor={(page) => `${PATH}?page=${page}`}
              preventScrollReset={preventScrollReset ? true : undefined}
              inPageMove={options.inPageMove === true ? true : undefined}
            />
          </>
        ),
        // The initial read (page 2) answers; with `hangReads` every page turn's read never returns.
        loader: ({ request }) =>
          options.hangReads === true && new URL(request.url).searchParams.get("page") !== "2"
            ? new Promise<never>(() => {})
            : {},
      },
    ],
    { initialEntries: [`${PATH}?page=2`] },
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

async function pressNumber(label: string): Promise<void> {
  const link = Array.from(container.querySelectorAll<HTMLAnchorElement>("nav a")).find(
    (candidate) => candidate.textContent === label,
  );
  expect(link?.getAttribute("href")).toBe(`${PATH}?page=${label}`);
  await act(async () => {
    link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it("asks the router to preserve scroll on page links with preventScrollReset (AC3)", async () => {
  const router = await mount(true);
  expect(router.state.preventScrollReset).toBe(false);
  await pressNumber("1");
  expect(router.state.location.search).toBe("?page=1");
  expect(router.state.preventScrollReset).toBe(true);
});

it("returns to the top on page navigation by default (AC3)", async () => {
  const router = await mount(false);
  await pressNumber("3");
  expect(router.state.location.search).toBe("?page=3");
  expect(router.state.preventScrollReset).toBe(false);
});

it("ignores preventScrollReset in button mode without changing markup (AC3)", () => {
  const plain = renderJa(<Pagination page={2} pageCount={3} onPageChange={() => undefined} />);
  const asked = renderJa(
    <Pagination page={2} pageCount={3} onPageChange={() => undefined} preventScrollReset />,
  );
  expect(asked).toBe(plain);
});

describe("Pagination inPageMove × NavigationProgress", () => {
  function scrimCount(): number {
    return container.querySelectorAll('[data-testid="navigation-progress"]').length;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks inPageMove navigation in location.state, preserves preventScrollReset and shows no overlay after 160ms with a pending loader", async () => {
    const router = await mount(false, { inPageMove: true, hangReads: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      const link = Array.from(container.querySelectorAll<HTMLAnchorElement>("nav a")).find(
        (candidate) => candidate.textContent === "3",
      );
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.search).toBe("?page=3");
    expect(isInPageMove(router.state.navigation.location?.state)).toBe(true);
    expect(router.state.preventScrollReset).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS + 10);
    });
    expect(scrimCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(scrimCount()).toBe(0);
  });

  it("shows no overlay at 149ms and one at 150ms for the same unmarked navigation", async () => {
    const router = await mount(false, { hangReads: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      const link = Array.from(container.querySelectorAll<HTMLAnchorElement>("nav a")).find(
        (candidate) => candidate.textContent === "3",
      );
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(router.state.navigation.state).toBe("loading");
    expect(isInPageMove(router.state.navigation.location?.state)).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS - 1);
    });
    expect(scrimCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(scrimCount()).toBe(1);
  });
});
