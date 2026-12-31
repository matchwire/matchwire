// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData, useRouteError } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RouteErrorContent } from "../components/shell/route-error";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import type { Route } from "./+types/decision-detail";
import DecisionDetailPage, { clientAction } from "./decision-detail";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const loaderData = {
  realm: "candidate" as const,
  metaTitle: "matchwire",
  shell: { name: "Minato Aizawa" },
  view: {
    kind: "frame",
    decision: {
      kind: "frame" as const,
      ref: "salary" as const,
      waitingSince: new Date("2026-07-01T00:00:00.000Z"),
      subject: { companyName: "", jobTitle: null },
      admittedCount: 1,
    },
    jobs: [
      {
        jobId: uuid(201),
        companyName: "Acme Ltd.",
        jobTitle: "Backend Engineer",
        band: "high" as const,
        rankerVersion: "content-rrf-v1",
      },
    ],
  },
};

let container: HTMLElement;
let root: Root;

function Host() {
  const data = useLoaderData();
  return <DecisionDetailPage {...({ loaderData: data } as unknown as Route.ComponentProps)} />;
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

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("frame detail network failure before a decision", () => {
  it("shows one inline failure without retry or home navigation, retains the action and clears on the next response", async () => {
    let failing = true;
    const received: string[] = [];
    const router = createMemoryRouter(
      [
        {
          path: "/decisions/:kind/:ref",
          loader: () => loaderData,
          action: ({ request, params, context }) =>
            clientAction({
              request,
              params,
              context,
              serverAction: async () => {
                received.push(String((await request.formData()).get("_action")));
                if (failing) throw new TypeError("Failed to fetch");
                return { ok: true as const };
              },
            } as unknown as Parameters<typeof clientAction>[0]),
          HydrateFallback: () => null,
          ErrorBoundary: Boundary,
          Component: Host,
        },
      ],
      { initialEntries: ["/decisions/frame/salary"] },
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

    const revisit = container.querySelector<HTMLElement>("[data-testid='decision-frame-revisit']");
    if (revisit === null) throw new Error("frame revisit missing");
    await act(async () => revisit.click());
    await flush();

    expect(received).toEqual(["frame-revisit"]);
    expect(container.textContent).not.toContain("ホームへ戻る");
    const banners = container.querySelectorAll<HTMLElement>("[data-testid='send-failed']");
    expect(banners).toHaveLength(1);
    const banner = banners[0] as HTMLElement;
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain(jaCommon.error.sendFailed);
    expect(container.querySelector("[data-testid='send-failed-retry']")).toBeNull();
    // At the end of the page's column, after the decision frame.
    expect(banner.parentElement?.lastElementChild).toBe(banner);
    expect(container.querySelector("[data-testid='decision-frame-revisit']")).not.toBeNull();

    failing = false;
    await act(async () =>
      container.querySelector<HTMLElement>("[data-testid='decision-frame-revisit']")?.click(),
    );
    await flush();
    expect(received).toEqual(["frame-revisit", "frame-revisit"]);
    expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  });
});
