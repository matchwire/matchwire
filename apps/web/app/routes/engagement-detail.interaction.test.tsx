// @vitest-environment jsdom
import type { EngagementTimeline } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaCommon from "../locales/ja/common.json";
import jaEngagements from "../locales/ja/engagements.json";
import { toastWords } from "../testing/toast-words";
import type { Route } from "./+types/engagement-detail";
import EngagementDetailPage from "./engagement-detail";

// A failed send does not tell us whether the server recorded the withdrawal.
declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "11111111-1111-4111-8111-111111111111";

const timeline: EngagementTimeline = {
  jobId: JOB_ID,
  companyName: "Acme Ltd.",
  job: { title: "Founding Engineer", summary: "Build the marketplace.", published: true },
  via: "apply",
  ended: false,
  shareEndsAt: null,
  stage: "screening",
  nextActor: "their_agent",
  threadId: null,
  candidacyId: "33333333-3333-4333-8333-333333333333",
  candidacyState: "applied",
  appliedAt: new Date(Date.UTC(2026, 5, 1, 9, 0)),
  confirmedSlot: null,
  cancelledInterview: null,
  entries: [],
};

let container: HTMLElement;
let root: Root;

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const byTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const toasts = (): HTMLElement[] =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']"));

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

describe("withdrawal interrupted before recording an engagement decision", () => {
  it("shows only a send failure toast and keeps withdrawal available", async () => {
    const received: string[] = [];
    const loaderData = {
      metaTitle: "In progress — matchwire",
      timeline,
      timeZone: "Asia/Tokyo",
      materialRoom: null,
      residualMaterials: false,
      residualContacts: false,
      graceRunning: false,
      pairClosed: false,
    };
    const router = createMemoryRouter(
      [
        {
          path: "/engagements/:jobId",
          // The hand's arm depends only on the answer's shape.
          action: async ({ request }) => {
            received.push(String((await request.formData()).get("_action")));
            return data({ transportFailed: true as const }, { status: 503 });
          },
          Component: () => (
            <EngagementDetailPage {...({ loaderData } as unknown as Route.ComponentProps)} />
          ),
        },
      ],
      { initialEntries: [`/engagements/${JOB_ID}`] },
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

    await act(async () => byTestId("engagement-withdraw-open")?.click());
    await act(async () => byTestId("engagement-withdraw-confirm")?.click());
    await flush();

    expect(received).toEqual(["withdraw"]);
    const words = toasts().map(toastWords);
    expect(words).toEqual([jaCommon.error.sendFailed]);
    expect(words.join("")).not.toContain(jaEngagements.toast.recordNote);
    expect(byTestId("engagement-withdraw-open")).not.toBeNull();
    expect(byTestId("route-error")).toBeNull();
  });
});
