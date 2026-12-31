// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { ProfileDirtyBoundary, useProfileDirtyState } from "./profile-dirty-state";

/**
 * The boundary's two guards: `beforeunload` is cancelled only
 * while a scope is unsaved, and the router guard reads the registry's
 * synchronous ref — a `navigate()` in the same tick as `markSaved` (the
 * brief's publish landing, R4) passes without a question.
 */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let dirty: ReturnType<typeof useProfileDirtyState>;

function Probe() {
  dirty = useProfileDirtyState();
  return <p data-testid="probe">probe</p>;
}

beforeEach(async () => {
  router = createMemoryRouter(
    [
      {
        path: "/edit",
        element: (
          <ProfileDirtyBoundary>
            <Probe />
          </ProfileDirtyBoundary>
        ),
      },
      { path: "/next", element: <p data-testid="next">next</p> },
    ],
    { initialEntries: ["/edit"] },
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
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

function fireBeforeUnload(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

it("prevents beforeunload only while unsaved and removes the guard after saving (AC10)", async () => {
  expect(fireBeforeUnload()).toBe(false);
  await act(async () => dirty?.markDirty("posting"));
  expect(fireBeforeUnload()).toBe(true);
  await act(async () => dirty?.markSaved("posting"));
  expect(fireBeforeUnload()).toBe(false);
});

it("confirms router navigation with unsaved edits and stays in place on cancel", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await act(async () => dirty?.markDirty("posting"));
  await act(async () => {
    await router.navigate("/next");
  });
  expect(confirm).toHaveBeenCalledWith("保存していない変更があります。このページを離れますか？");
  expect(router.state.location.pathname).toBe("/edit");
  confirm.mockReturnValue(true);
  await act(async () => {
    await router.navigate("/next");
  });
  expect(router.state.location.pathname).toBe("/next");
});

it("reads a synchronous ref to skip confirmation for navigation in the same tick as markSaved (R4)", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await act(async () => dirty?.markDirty("posting"));
  // No render between the two calls: a render-captured boolean would still block.
  await act(async () => {
    dirty?.markSaved("posting");
    await router.navigate("/next");
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/next");
});

it("allows settings-only opening, tabs, closing and history navigation without prompting on unsaved changes", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await act(async () => dirty?.markDirty("posting"));
  const at = () => `${router.state.location.pathname}${router.state.location.search}`;
  const move = async (to: string | number, replace = false) => {
    await act(async () => {
      if (typeof to === "number") await router.navigate(to);
      else await router.navigate(to, { replace });
    });
    return at();
  };
  expect(await move("/edit?settings=account")).toBe("/edit?settings=account");
  expect(await move("/edit?settings=notifications", true)).toBe("/edit?settings=notifications");
  expect(await move("/edit", true)).toBe("/edit");
  expect(await move("/edit?settings=account")).toBe("/edit?settings=account");
  expect(await move(-1)).toBe("/edit");
  expect(await move(1)).toBe("/edit?settings=account");
  expect(confirm).not.toHaveBeenCalled();
  // The edit is still unsaved: the page asks at the first real leave.
  expect(fireBeforeUnload()).toBe(true);
});

it("prompts once for page, mixed overlay and same-URL navigation and preserves location on refusal", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await act(async () => dirty?.markDirty("posting"));
  await act(async () => {
    await router.navigate("/edit?settings=account");
  });
  expect(confirm).not.toHaveBeenCalled();
  const refused = [
    "/next",
    "/next?settings=account",
    "/edit?settings=notifications&sort=new",
    "/edit?sort=new",
    "/edit?settings=account",
    "/edit?settings=account#section",
  ];
  for (const [index, to] of refused.entries()) {
    await act(async () => {
      await router.navigate(to);
    });
    expect(confirm, to).toHaveBeenCalledTimes(index + 1);
    expect(`${router.state.location.pathname}${router.state.location.search}`, to).toBe(
      "/edit?settings=account",
    );
  }
  confirm.mockReturnValue(true);
  await act(async () => {
    await router.navigate("/next");
  });
  expect(confirm).toHaveBeenCalledTimes(refused.length + 1);
  expect(router.state.location.pathname).toBe("/next");
});
