// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { OrgPageFrame } from "./org-page-frame";

/**
 * Every org settings tab shares one page heading — organization settings, the h1 alone
 * with no explanatory line under it (D-163) — and carries its own tab name
 * as the panel heading. The rail reads the staff shell's viewer flags through
 * the layout's loader data.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

async function mount(shell: { isAdmin: boolean; editionNavItems?: readonly string[] }) {
  const router = createMemoryRouter(
    [
      {
        id: "layouts/staff-shell",
        path: "/",
        loader: () => ({ shell: { orgName: "Example Corp", editionNavItems: [], ...shell } }),
        HydrateFallback: () => null,
        children: [
          {
            path: "org/profile",
            Component: () => <OrgPageFrame tab="Tab heading">panel-body</OrgPageFrame>,
          },
        ],
      },
    ],
    { initialEntries: ["/org/profile"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("OrgPageFrame", () => {
  it("shows only the organization settings h1 without a subtitle and uses h2 for tab content", async () => {
    await mount({ isAdmin: true });
    const header = container.querySelector("header");
    expect(header?.querySelector("h1")?.textContent).toBe("組織設定");
    // No `<p>` under the h1: the PageHeader gets no description (D-163).
    expect(header?.querySelector("p")).toBeNull();
    expect(header?.textContent).toBe("組織設定");
    // Nor beside it. Goes in the pull request that supersedes D-163.
    expect(
      Array.from(header?.parentElement?.children ?? [], ({ tagName }) => tagName),
      "the sentence under Organization settings is retired (D-163)",
    ).toEqual(["HEADER", "DIV"]);
    const tabHeading = container.querySelector("[data-testid='org-tab-heading']");
    expect(tabHeading?.tagName).toBe("H2");
    expect(tabHeading?.textContent).toBe("Tab heading");
  });

  it("reflects shell viewer flags with three core tabs for admins and none for other staff", async () => {
    await mount({ isAdmin: true });
    expect(container.querySelector("[data-testid='org-nav-auth']")).not.toBeNull();
    expect(container.querySelectorAll("[data-testid='org-nav'] a")).toHaveLength(3);
    // The usage tab and the billing tab are the EE web bundle's items, not core tabs.
    expect(container.querySelector("[data-testid='org-nav-billing']")).toBeNull();
    act(() => {
      root.unmount();
    });
    container.remove();

    await mount({ isAdmin: false });
    expect(container.querySelector("[data-testid='org-nav-profile']")).toBeNull();
    expect(container.querySelectorAll("[data-testid='org-nav'] a")).toHaveLength(0);
    expect(container.querySelector("[data-testid='org-nav-billing']")).toBeNull();
  });
});
