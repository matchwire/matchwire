// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  RouterProvider,
  useActionData,
  useLoaderData,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { byTestId } from "../components/kept-read.test-helper";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/evaluation-requests";
import EvaluationRequestsPage from "./evaluation-requests";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REQUEST_ID = "33333333-3333-4333-8333-333333333333";

/** Mutable server-side status — revalidation reads the flipped value. */
let serverStatus: "open" | "canceled" = "open";
/** Marker-less-leg loader flag (`?canceled=1`) — stays Banner-rendered. */
let noticeCanceled = false;
/** When set, the action refuses with this typed 400 body instead. */
let refusal: string | null = null;
/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function PageHarness() {
  const loaderData = useLoaderData();
  const actionData = useActionData();
  const props = { loaderData, actionData, params: {} };
  return (
    <>
      <EvaluationRequestsPage {...(props as unknown as Route.ComponentProps)} />
      <Toaster />
    </>
  );
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/evaluation-requests",
        Component: PageHarness,
        loader: () => ({
          metaTitle: "x",
          entries: [
            {
              id: REQUEST_ID,
              jobTitle: "SRE Lead",
              requesterName: "Hana Request",
              evaluatorName: "Taro Reviewer",
              origin: "manual",
              status: serverStatus,
              createdAt: "2026-01-10T00:00:00.000Z",
              itemCount: 2,
              evaluatedCount: 0,
            },
          ],
          page: 2,
          total: 21,
          pageSize: 20,
          timeZone: null,
          tab: "sent",
          requested: false,
          canceled: noticeCanceled,
        }),
        action: async ({ request }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") body[name] = value;
          }
          actionBodies.push(body);
          if (refusal !== null) return data({ error: refusal }, { status: 400 });
          serverStatus = "canceled";
          return { ok: true };
        },
      },
    ],
    { initialEntries: ["/evaluation-requests?tab=sent&page=2"] },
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
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  serverStatus = "open";
  noticeCanceled = false;
  refusal = null;
  actionBodies = [];
});

const canceledToasts = (): HTMLElement[] =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter((node) =>
    node.textContent?.includes("評価依頼を取り消しました。"),
  );

describe("submitting evaluation cancellations through a fetcher", () => {
  it("shows refusals in the request-error banner without a toast", async () => {
    refusal = "This request has already been canceled.";
    await mount();
    const before = router.state.location;

    await act(async () => {
      byTestId(`request-cancel-${REQUEST_ID}`)?.click();
    });

    expect(router.state.location.key).toBe(before.key);
    expect(byTestId("request-error")?.textContent).toContain(
      "This request has already been canceled.",
    );
    expect(canceledToasts()).toHaveLength(0);
    // The row keeps its open state — the write never happened.
    expect(byTestId(`request-status-${REQUEST_ID}`)?.textContent).toBe("依頼中");
  });

  it("sends the panel marker, stays on the page, refreshes the row and toasts once", async () => {
    await mount();
    const before = router.state.location;
    expect(byTestId(`request-status-${REQUEST_ID}`)?.textContent).toBe("依頼中");

    await act(async () => {
      byTestId(`request-cancel-${REQUEST_ID}`)?.click();
    });

    // No navigation: the page-2 URL survives (path, search, key).
    expect(router.state.location.pathname).toBe(before.pathname);
    expect(router.state.location.search).toBe("?tab=sent&page=2");
    expect(router.state.location.key).toBe(before.key);
    // The action got ONE fetcher post carrying the marker.
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?._action).toBe("cancel");
    expect(actionBodies[0]?._panel).toBe("1");
    // Revalidation flipped the status chip and dropped the cancel button.
    expect(byTestId(`request-status-${REQUEST_ID}`)?.textContent).toBe("取り消し");
    expect(byTestId(`request-cancel-${REQUEST_ID}`)).toBeNull();
    // ONE success toast — and a FORCED extra revalidation must not re-fire
    // it (the armed ref is load-bearing, not incidental).
    expect(canceledToasts()).toHaveLength(1);
    await act(async () => {
      await router.revalidate();
    });
    expect(canceledToasts()).toHaveLength(1);
    expect(byTestId("request-error")).toBeNull();
  });

  it("retains the canceled=1 banner for unmarked requests", async () => {
    noticeCanceled = true;
    await mount();
    expect(byTestId("request-canceled-notice")?.textContent).toContain(
      "評価依頼を取り消しました。",
    );
  });
});
