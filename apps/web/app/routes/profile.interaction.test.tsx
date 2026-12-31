// @vitest-environment jsdom
import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData, useRouteError } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RouteErrorContent } from "../components/shell/route-error";
import { settleOverlayOpenFocus } from "../components/ui/overlay-open-focus.test-helper";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import type { ImportTraySourceView } from "../import-tray.server";
import jaCommon from "../locales/ja/common.json";
import jaProfile from "../locales/ja/profile.json";
import { toastWords } from "../testing/toast-words";
import type { Route } from "./+types/profile";
import ProfilePage, { clientAction } from "./profile";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SOURCE_ID = "11111111-1111-4111-8111-111111111111";
const ROW: ImportTraySourceView = {
  id: SOURCE_ID,
  kind: "file_document",
  label: "Resume.pdf",
  status: "drafted",
  stage: null,
  error: null,
  draftCount: 1,
  resolvedCount: 0,
  sectionCounts: [],
  createdAt: "2026-08-01T09:00:00.000Z",
  thumbnailUrl: null,
  url: null,
  hasFile: true,
  canShare: true,
  disclosure: { policy: "private", shares: [] },
};

const profile: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
};

const loaderData = {
  metaTitle: "Profile — matchwire",
  profile,
  version: 1,
  hasProfileMaterial: false,
  draftSections: [] as string[],
  verification: {},
  contacts: { email: "hanako@example.com", phone: null },
  importTray: {
    sources: [ROW],
    review: null,
    reviewCounts: { drafts: 0, conflicts: 0 },
    hasPending: false,
    storageConfigured: false,
  },
};

let container: HTMLElement;
let root: Root;
let received: Array<Record<string, unknown>>;
let failing: boolean;

function Host() {
  const data = useLoaderData();
  return <ProfilePage {...({ loaderData: data } as unknown as Route.ComponentProps)} />;
}

function Boundary() {
  return <RouteErrorContent error={useRouteError()} homeHref="/" />;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(): Promise<void> {
  received = [];
  failing = true;
  const router = createMemoryRouter(
    [
      {
        path: "/profile",
        loader: () => loaderData,
        // The framework's seat: the route's real `clientAction` over a
        // `serverAction` the dropped line cuts off until the line is back.
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              if (failing) throw new TypeError("Failed to fetch");
              return { ok: true as const, version: 2 };
            },
          } as unknown as Parameters<typeof clientAction>[0]),
        HydrateFallback: () => null,
        ErrorBoundary: Boundary,
        Component: Host,
      },
    ],
    { initialEntries: ["/profile"] },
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
  await flush();
}

afterEach(async () => {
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

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

const sendFailedBanners = (): HTMLElement[] =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-testid='send-failed']"));

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
  });
}

/** React's controlled fields need the native setter + input event (textarea included). */
async function type(testId: string, value: string): Promise<void> {
  const element = byTestId(testId) as HTMLInputElement | HTMLTextAreaElement;
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("/profile requests interrupted before a decision", () => {
  it("(a) shows one send-failed alert at the bottom without retry, material-delete-error or a home link on interrupted deletion", async () => {
    await mount();
    await click(`import-row-remove-${SOURCE_ID}`);
    await settleOverlayOpenFocus();
    // The confirm popover renders at the document's root, outside the page's container.
    const confirm = document.querySelector<HTMLElement>(
      `[data-testid='import-row-remove-confirm-${SOURCE_ID}']`,
    );
    if (confirm === null) throw new Error("remove confirm missing");
    await act(async () => confirm.click());
    await flush();

    expect(received).toEqual([{ _action: "delete-import-source", sourceId: SOURCE_ID }]);
    expect(container.textContent).not.toContain("ホームへ戻る");
    expect(container.querySelector("[data-testid='material-delete-error']")).toBeNull();
    const banners = sendFailedBanners();
    expect(banners).toHaveLength(1);
    const banner = banners[0] as HTMLElement;
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain(jaCommon.error.sendFailed);
    expect(container.querySelector("[data-testid='send-failed-retry']")).toBeNull();
    // At the end of the document column, after the editor's sections.
    expect(banner.parentElement?.lastElementChild).toBe(banner);
    expect(banner.parentElement?.contains(byTestId("section-basics"))).toBe(true);
  });

  it("(b) shows one send-failed alert at IntentFailureBanner, retains basics inputs without hitting ErrorBoundary and clears on the next response", async () => {
    await mount();
    const summary = "Ten years building payment infrastructure.";
    await type("basics-summary", summary);
    await click("basics-save");
    await flush();

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ _action: "update-basics" });
    expect(container.textContent).not.toContain("ホームへ戻る");
    const banners = sendFailedBanners();
    expect(banners).toHaveLength(1);
    const banner = banners[0] as HTMLElement;
    expect(byTestId("section-basics").contains(banner)).toBe(true);
    expect(container.querySelector("[data-testid='basics-error']")).toBeNull();
    expect(container.querySelector("[data-testid='basics-field-errors']")).toBeNull();
    expect(container.querySelector("[data-testid='send-failed-retry']")).toBeNull();
    expect((byTestId("basics-summary") as HTMLTextAreaElement).value).toBe(summary);

    // The line is back: the same button sends the same fields again.
    failing = false;
    await click("basics-save");
    await flush();
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual(received[0]);
    expect(sendFailedBanners()).toHaveLength(0);
    const words = Array.from(container.querySelectorAll("[data-testid='toast']")).map(toastWords);
    expect(words).toContain(jaProfile.editor.toast.saved);
  });
});
