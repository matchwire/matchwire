// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import jaCommon from "../../locales/ja/common.json";
import { DataSettings } from "./data-settings";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const byTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

describe("network loss before account deletion completes on the data tab", () => {
  it("shows send-failed within the tab without delete-error and retains confirmation", async () => {
    const received: string[] = [];
    const router = createMemoryRouter(
      [
        {
          path: "/host",
          element: (
            <DataSettings
              keepsOrganizationSeat={false}
              name="Taro Candidate"
              action="/api/settings-data"
            />
          ),
        },
        {
          path: "/api/settings-data",
          action: async ({ request }) => {
            received.push(String((await request.formData()).get("_action")));
            return data({ transportFailed: true as const }, { status: 503 });
          },
        },
      ],
      { initialEntries: ["/host"] },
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
    await flush();

    await act(async () => byTestId("delete-start")?.click());
    await act(async () => byTestId("delete-confirm")?.click());
    await flush();

    expect(received).toEqual(["erase"]);
    const banner = byTestId("data-delete-content")?.querySelector("[data-testid='send-failed']");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
    expect(byTestId("delete-error")).toBeNull();
    // The pressed confirm is still on screen and is the retry (D-248).
    expect(byTestId("delete-confirm")).not.toBeNull();
  });
});
