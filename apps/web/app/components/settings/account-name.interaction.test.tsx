// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useRouteError } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import jaSettings from "../../locales/ja/settings.json";
import { setInputValue } from "../../testing/ime-interaction-test-utils";
import jaCommon from "../../locales/ja/common.json";
import { clientAction } from "../../routes/api-org-settings-account";
import { RouteErrorContent } from "../shell/route-error";
import { AccountSettings } from "./avatar-settings";

/**
 * The staff account tab's name row (ADR-0188) over a live fetcher: the one
 * input posts `save-name` with the display name on the account wire, a
 * success confirms in-face (Banner), and a refusal lands in the row's error
 * Banner — the time-zone section's exact grammar, never a toast.
 */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let pending: Array<{ form: Record<string, unknown>; resolve: (value: unknown) => void }>;

async function mount(children: React.ReactNode): Promise<void> {
  pending = [];
  const router = createMemoryRouter(
    [
      { path: "/company", loader: () => ({}), HydrateFallback: () => null, element: children },
      {
        path: "/api/org-settings-account",
        action: async ({ request }) => {
          const form = Object.fromEntries((await request.formData()).entries());
          return await new Promise((resolve) => pending.push({ form, resolve }));
        },
      },
    ],
    { initialEntries: ["/company"] },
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
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function inputOf(testId: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`[data-testid='${testId}']`);
  if (input === null) throw new Error(`${testId} not rendered`);
  return input;
}

function text(testId: string): string | null {
  return container.querySelector(`[data-testid='${testId}']`)?.textContent ?? null;
}

const DATA = { email: "staff@example.com", avatarStorageConfigured: false };

describe("AccountSettings — the staff name row", () => {
  it("prefilled with the display name; rewriting and saving posts save-name with ONE name field and confirms in-face", async () => {
    await mount(
      <AccountSettings
        data={DATA}
        avatarUrl={null}
        name="Hana Smith"
        action="/api/org-settings-account"
        nameEditor={{ name: "Hana Smith" }}
      />,
    );
    expect(inputOf("account-name-input").value).toBe("Hana Smith");

    await setInputValue(inputOf("account-name-input"), "Hana Yamada");
    await act(async () => {
      (container.querySelector("[data-testid='account-name-save']") as HTMLButtonElement).click();
    });
    await flush();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form).toEqual({ _action: "save-name", name: "Hana Yamada" });
    await act(async () => pending[0]?.resolve({ ok: true }));
    await flush();
    expect(container.textContent).toContain(jaSettings.account.nameSaved);
    expect(text("account-name-error")).toBeNull();
  });

  it("a refusal (blank name) lands in the row's error Banner", async () => {
    await mount(
      <AccountSettings
        data={DATA}
        avatarUrl={null}
        name="Hana Smith"
        action="/api/org-settings-account"
        nameEditor={{ name: "Hana Smith" }}
      />,
    );
    await setInputValue(inputOf("account-name-input"), "");
    await act(async () => {
      (container.querySelector("[data-testid='account-name-save']") as HTMLButtonElement).click();
    });
    await flush();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form).toEqual({ _action: "save-name", name: "" });
    await act(async () =>
      pending[0]?.resolve(data({ error: jaSettings.account.nameRequired }, { status: 400 })),
    );
    await flush();
    expect(text("account-name-error")).toBe(jaSettings.account.nameRequired);
  });
});

describe("AccountSettings — a name save cut off before the verdict", () => {
  it("stays in the tab: the wire's real clientAction answers into the row's Banner, the value stays, and the save goes again", async () => {
    let failing = true;
    const received: Record<string, unknown>[] = [];
    function Boundary() {
      return <RouteErrorContent error={useRouteError()} homeHref="/org" />;
    }
    const router = createMemoryRouter(
      [
        {
          path: "/company",
          loader: () => ({}),
          HydrateFallback: () => null,
          ErrorBoundary: Boundary,
          element: (
            <AccountSettings
              data={DATA}
              avatarUrl={null}
              name="Hana Smith"
              action="/api/org-settings-account"
              nameEditor={{ name: "Hana Smith" }}
            />
          ),
        },
        {
          path: "/api/org-settings-account",
          // The framework's seat: the resource route's real `clientAction`
          // over a `serverAction` the dropped line cuts off.
          action: ({ request, params, context }) =>
            clientAction({
              request,
              params,
              context,
              serverAction: async () => {
                received.push(Object.fromEntries((await request.formData()).entries()));
                if (failing) throw new TypeError("Failed to fetch");
                return { ok: true as const };
              },
            } as unknown as Parameters<typeof clientAction>[0]),
        },
      ],
      { initialEntries: ["/company"] },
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

    await setInputValue(inputOf("account-name-input"), "Hana Yamada");
    const save = async () => {
      await act(async () => {
        (container.querySelector("[data-testid='account-name-save']") as HTMLButtonElement).click();
      });
      await flush();
    };
    await save();

    expect(received).toEqual([{ _action: "save-name", name: "Hana Yamada" }]);
    expect(container.textContent).not.toContain(jaCommon.error.backHome);
    const banner = container
      .querySelector("[data-testid='account-name']")
      ?.querySelector<HTMLElement>("[data-testid='send-failed']");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
    expect(inputOf("account-name-input").value).toBe("Hana Yamada");

    failing = false;
    await save();
    expect(received).toHaveLength(2);
    expect(container.textContent).toContain(jaSettings.account.nameSaved);
    expect(text("send-failed")).toBeNull();
  });
});
