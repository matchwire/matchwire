// @vitest-environment jsdom
import type { JobEvalAspect, JobEvaluationForm } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  type ActionFunctionArgs,
  createMemoryRouter,
  data,
  RouterProvider,
  useLoaderData,
  useRouteError,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/job-settings";
import { RouteErrorContent } from "../components/shell/route-error";
import jaCommon from "../locales/ja/common.json";
import jaJobs from "../locales/ja/jobs.json";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import JobSettingsPage, { clientAction, shouldRevalidate } from "./job-settings";
import { toastWords } from "../testing/toast-words";
import { settleOverlayOpenFocus } from "../components/ui/overlay-open-focus.test-helper";
import { settleReturnedFocus } from "../components/ui/overlay-open-focus.test-helper";
import { unpressable } from "../testing/unpressable";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "00000000-0000-4000-8000-000000000077";

let serverForm: JobEvaluationForm = { doc: [], interview: [] };
let serverRequisitionState: "open" | "on_hold" | "filled" | "closed" = "open";
let actionBodies: Record<string, string>[] = [];
let loaderRunCount = 0;
/** While true every POST is cut off before the server, as a dropped line throws. */
let transportDown = false;
/** When set, every POST's answer waits on it — the in-flight face is read meanwhile. */
let actionGate: Promise<void> | null = null;
/** When set, the seat's moves are refused with these words, as a stale state is. */
let seatRefusal: string | null = null;
/** When set with a refusal, the seat moved there in another tab first, so the reload drops the hand. */
let seatMovedElsewhere: "open" | "on_hold" | "filled" | "closed" | null = null;
let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function PageHarness() {
  const loaderData = useLoaderData();
  return (
    <>
      <JobSettingsPage
        {...({ loaderData, params: { jobId: JOB_ID } } as unknown as Route.ComponentProps)}
      />
      <Toaster />
    </>
  );
}

/** The shell's boundary face — what a cut-off write would land on without the route's `clientAction`. */
function Boundary() {
  return <RouteErrorContent error={useRouteError()} homeHref="/org" />;
}

/**
 * The framework's seat for `clientAction`: the route's real one over the fake
 * server's action — which a dropped line cuts off with the fetch's `TypeError`.
 */
function guarded<Route extends { action: (args: ActionFunctionArgs) => Promise<unknown> }>(
  route: Route,
) {
  const serve = route.action;
  return {
    ...route,
    ErrorBoundary: Boundary,
    action: (args: ActionFunctionArgs) =>
      clientAction({
        ...args,
        serverAction: () =>
          transportDown ? Promise.reject(new TypeError("Failed to fetch")) : serve(args),
      } as unknown as Parameters<typeof clientAction>[0]),
  };
}

async function mount(initialUrl = `/jobs/${JOB_ID}/settings`): Promise<void> {
  router = createMemoryRouter(
    [
      guarded({
        path: "/jobs/:jobId/settings",
        Component: PageHarness,
        shouldRevalidate,
        loader: () => {
          loaderRunCount += 1;
          return {
            metaTitle: "x",
            title: "SRE",
            published: true,
            requisitionState: serverRequisitionState,
            hasConvertedHire: false,
            canRepublish: false,
            form: {
              doc: serverForm.doc.map((aspect) => ({ ...aspect })),
              interview: serverForm.interview.map((aspect) => ({ ...aspect })),
            },
          };
        },
        action: async ({ request }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") body[name] = value;
          }
          actionBodies.push(body);
          if (actionGate !== null) await actionGate;
          if (body.intent === "requisition") {
            if (seatRefusal !== null) {
              if (seatMovedElsewhere !== null) serverRequisitionState = seatMovedElsewhere;
              return data({ error: seatRefusal }, { status: 400 });
            }
            serverRequisitionState = body.to as typeof serverRequisitionState;
            return { ok: true, to: body.to };
          }
          const laneKey = body.stage === "doc" ? "doc" : "interview";
          const lane = serverForm[laneKey];
          const label = (body.label ?? "").trim();
          const options = form.getAll("option").filter((v): v is string => typeof v === "string");
          const aspect: JobEvalAspect =
            body.type === "text"
              ? { type: "text", label, required: body.required === "true" }
              : {
                  type: body.type === "multi" ? "multi" : "choice",
                  label,
                  required: body.required === "true",
                  options,
                };
          const duplicate = (excluding: number | null) =>
            lane.some((row, at) => at !== excluding && row.label === label);
          if (body.intent === "evaluation-aspect-add") {
            if (duplicate(null)) {
              return data(
                {
                  error: jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", {
                    aspect: label,
                  }),
                },
                { status: 400 },
              );
            }
            lane.push(aspect);
            return { ok: true, intent: body.intent, aspect: label };
          }
          if (body.intent === "evaluation-aspect-update") {
            const index = Number(body.index);
            if (duplicate(index)) {
              return data(
                {
                  error: jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", {
                    aspect: label,
                  }),
                },
                { status: 400 },
              );
            }
            lane[index] = aspect;
            return { ok: true, intent: body.intent, aspect: label };
          }
          if (body.intent === "evaluation-aspect-move") {
            const [moved] = lane.splice(Number(body.from), 1);
            if (moved !== undefined) lane.splice(Number(body.to), 0, moved);
            return { ok: true, intent: body.intent, aspect: "" };
          }
          if (body.intent === "evaluation-aspect-restore") {
            if (duplicate(null)) {
              return data(
                {
                  error: jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", {
                    aspect: label,
                  }),
                },
                { status: 400 },
              );
            }
            lane.splice(Math.min(Number(body.index), lane.length), 0, aspect);
            return { ok: true, intent: body.intent, aspect: label };
          }
          lane.splice(Number(body.index), 1);
          return { ok: true, intent: body.intent, aspect: label };
        },
      }),
    ],
    { initialEntries: [initialUrl] },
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
  await settleReturnedFocus();
  serverForm = { doc: [], interview: [] };
  serverRequisitionState = "open";
  actionBodies = [];
  loaderRunCount = 0;
  transportDown = false;
  actionGate = null;
  seatRefusal = null;
  seatMovedElsewhere = null;
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId)?.click();
  });
  await flush();
}

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const rows = (testId = "doc-aspects"): string[] =>
  Array.from(document.querySelectorAll<HTMLElement>(`[data-testid='${testId}-row']`)).map(
    (node) => node.querySelector("[data-testid^='doc-aspects-edit-'] > span")?.textContent ?? "",
  );

const toasts = (): string[] =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).map((node) =>
    toastWords(node),
  );

async function typeQuestion(text: string, testId = "doc-aspects"): Promise<void> {
  await setInputValue(byTestId(`${testId}-question`) as HTMLInputElement, text);
}

describe("criterion editor cards", () => {
  it("adds and removes rows from an empty state with fetcher submissions and distinct toasts", async () => {
    await mount();
    expect(byTestId("doc-aspects-empty")?.textContent).toContain(
      "書類選考の観点はまだありません。足すと、書類の判断と評価の画面に並びます。",
    );
    const before = router.state.location;
    await click("doc-aspects-add");
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    await typeQuestion("Field work and incident response");
    // answer type=free text (the default is choice).
    await act(async () => {
      const select = byTestId("doc-aspects-type") as HTMLSelectElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "text");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("doc-aspects-save");
    expect(router.state.location.key).toBe(before.key);
    expect(actionBodies).toEqual([
      {
        intent: "evaluation-aspect-add",
        stage: "doc",
        type: "text",
        label: "Field work and incident response",
        required: "false",
      },
    ]);
    expect(rows()).toEqual(["Field work and incident response"]);
    expect(byTestId("doc-aspects-card")).toBeNull();
    expect(byTestId("doc-aspects-empty")).toBeNull();
    expect(
      toasts().some((text) =>
        text.includes("観点「Field work and incident response」を足しました。"),
      ),
    ).toBe(true);
    // The row is the edit entrance; deletion lives inside the card.
    await click("doc-aspects-edit-0");
    expect(byTestId("doc-aspects-card")).not.toBeNull();
    await click("doc-aspects-delete");
    expect(actionBodies[1]).toEqual({
      intent: "evaluation-aspect-remove",
      stage: "doc",
      index: "0",
      label: "Field work and incident response",
    });
    expect(rows()).toEqual([]);
    expect(
      toasts().some((text) =>
        text.includes("観点「Field work and incident response」を削除しました。"),
      ),
    ).toBe(true);
  });

  it("prevents duplicate posts locally and matches the server 400 toast", async () => {
    serverForm = {
      doc: [{ type: "text", label: "Collaboration", required: false }],
      interview: [],
    };
    await mount();
    await click("doc-aspects-add");
    await act(async () => {
      const select = byTestId("doc-aspects-type") as HTMLSelectElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "text");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await typeQuestion("Collaboration");
    await click("doc-aspects-save");
    expect(actionBodies).toEqual([]);
    expect(
      toasts().filter((text) =>
        text.includes(
          jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", { aspect: "Collaboration" }),
        ),
      ),
    ).toHaveLength(1);
    // A stale client list (another tab added it) still meets the server's refusal.
    serverForm.doc.push({ type: "text", label: "Long-term operations", required: false });
    await typeQuestion("Long-term operations");
    await click("doc-aspects-save");
    expect(actionBodies).toHaveLength(1);
    expect(
      toasts().filter((text) =>
        text.includes(
          jaTestInstance().t("jobs:settingsTab.evalForm.duplicate", {
            aspect: "Long-term operations",
          }),
        ),
      ),
    ).toHaveLength(1);
  });
});

describe("settings rail", () => {
  it("defaults to document criteria, supports seat and legacy interview links and changes panels without reload", async () => {
    await mount();
    expect(loaderRunCount).toBe(1);
    expect(byTestId("settings-doc-eval")).not.toBeNull();
    expect(byTestId("settings-seat")).toBeNull();
    expect(byTestId("settings-panel-link-doc-eval")?.getAttribute("aria-current")).toBe("page");
    await act(async () => {
      await router.navigate(`/jobs/${JOB_ID}/settings?panel=seat`);
    });
    expect(byTestId("settings-seat")).not.toBeNull();
    expect(byTestId("settings-doc-eval")).toBeNull();
    expect(byTestId("settings-panel-link-seat")?.getAttribute("aria-current")).toBe("page");
    expect(byTestId("settings-panel-link-doc-eval")?.getAttribute("aria-current")).toBeNull();
    expect(loaderRunCount).toBe(1);
    // The retired single-panel key lands on the interview lane (the mock's map).
    await act(async () => {
      await router.navigate(`/jobs/${JOB_ID}/settings?panel=eval`);
    });
    expect(byTestId("settings-interview-eval")).not.toBeNull();
    expect(byTestId("settings-panel-link-interview-eval")?.getAttribute("aria-current")).toBe(
      "page",
    );
    expect(loaderRunCount).toBe(1);
    await act(async () => {
      await router.navigate(`/jobs/${JOB_ID}/settings?panel=garbage`);
    });
    expect(byTestId("settings-doc-eval")).not.toBeNull();
    expect(loaderRunCount).toBe(1);
  });
});

describe("confirming requisition changes", () => {
  const seatUrl = `/jobs/${JOB_ID}/settings?panel=seat`;
  const confirmArmed = () => document.querySelectorAll("[data-confirm-armed='true']");
  const cancelButton = () =>
    document.querySelector<HTMLButtonElement>("[data-confirm-cancel='true']");
  // The earlier cases leave their toasts in the module-level store; only the
  // seat's completion toasts are this describe's.
  const seatToasts = () => toasts().filter((text) => text.endsWith("にしました。"));

  it("shows one named confirmation at a time, restores focus on Escape and submits pause once with a toast", async () => {
    await mount(seatUrl);

    await click("room-seat-to-on_hold");
    expect(actionBodies).toHaveLength(0);
    const question = byTestId("room-seat-question-on_hold");
    expect(question?.textContent).toContain("『SRE』");
    expect(question?.textContent).toContain("募集を停止");
    expect(byTestId("settings-seat-state")?.textContent).toContain("受付中");
    // The armed face takes focus on its cancel, never on the confirm.
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancelButton());

    // One armed face at a time: arming filled closes the pause question.
    await click("room-seat-to-filled");
    expect(byTestId("room-seat-question-on_hold")).toBeNull();
    expect(byTestId("room-seat-question-filled")?.textContent).toContain("募集は終了");
    expect(confirmArmed()).toHaveLength(1);
    expect(actionBodies).toHaveLength(0);

    // Escape inside the armed face disarms and returns focus to the trigger.
    await act(async () => {
      cancelButton()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(byTestId("room-seat-question-filled")).toBeNull();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("room-seat-to-filled"));
    expect(actionBodies).toHaveLength(0);

    // The armed step dispatches once; the toast names the new state.
    await click("room-seat-to-on_hold");
    await click("room-seat-confirm-on_hold");
    expect(actionBodies).toEqual([{ intent: "requisition", to: "on_hold" }]);
    expect(seatToasts()).toEqual(["一時停止にしました。"]);
    expect(byTestId("settings-seat-state")?.textContent).toContain("一時停止");
    expect(byTestId("room-seat-question-on_hold")).toBeNull();
  });

  it("resumes immediately with one click and a toast (AC4, Q2)", async () => {
    serverRequisitionState = "on_hold";
    await mount(seatUrl);

    await click("room-seat-to-open");
    expect(actionBodies).toEqual([{ intent: "requisition", to: "open" }]);
    expect(confirmArmed()).toHaveLength(0);
    expect(seatToasts()).toEqual(["受付中にしました。"]);
    expect(byTestId("settings-seat-state")?.textContent).toContain("受付中");
  });

  it("retains action focus on rejection and replaces the alert for identical retries", async () => {
    const REFUSAL = "This job is already open.";
    serverRequisitionState = "on_hold";
    seatRefusal = REFUSAL;
    await mount(seatUrl);
    const hand = () => byTestId("room-seat-to-open") as HTMLElement;
    const banner = () => byTestId("room-seat-error");

    hand().focus();
    await click("room-seat-to-open");
    const first = banner();
    expect(first?.getAttribute("role")).toBe("alert");
    expect(first?.textContent).toBe(REFUSAL);
    expect(document.activeElement).toBe(hand());

    let release: () => void = () => {};
    actionGate = new Promise((resolve) => (release = resolve));
    hand().focus();
    await click("room-seat-to-open");
    expect(actionBodies).toHaveLength(2);
    expect(banner()).toBeNull();
    await act(async () => release());
    await flush();
    const second = banner();
    expect(second?.getAttribute("role")).toBe("alert");
    expect(second?.textContent).toBe(REFUSAL);
    expect(second).not.toBe(first);
    expect(document.activeElement).toBe(hand());
  });

  it("focuses the admissions card and reports refusal when another tab resumes first", async () => {
    const REFUSAL = "This change to the hiring status is unavailable.";
    serverRequisitionState = "on_hold";
    seatRefusal = REFUSAL;
    seatMovedElsewhere = "open";
    await mount(seatUrl);

    byTestId("room-seat-to-open")?.focus();
    await click("room-seat-to-open");
    expect(byTestId("room-seat-to-open")).toBeNull();
    expect(byTestId("settings-seat-state")?.textContent).toContain("受付中");
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("settings-seat"));
    const banner = byTestId("room-seat-error");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toBe(REFUSAL);
  });

  it("focuses the admissions card and toasts after a successful one-click resume", async () => {
    serverRequisitionState = "on_hold";
    await mount(seatUrl);

    byTestId("room-seat-to-open")?.focus();
    await click("room-seat-to-open");
    expect(byTestId("room-seat-to-open")).toBeNull();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("settings-seat"));
    expect(seatToasts()).toEqual(["受付中にしました。"]);
  });

  const expectBusy = (testId: string) => {
    const button = byTestId(testId) as HTMLButtonElement;
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(button)).toBe(true);
  };
  /** A hand on the same fetcher while another send runs: disabled, no spinner. */
  const expectHeld = (testId: string) => {
    const button = byTestId(testId) as HTMLButtonElement;
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(button)).toBe(true);
  };
  /** The idle face: pressable, no spinner. */
  const expectIdle = (testId: string) => {
    const button = byTestId(testId) as HTMLButtonElement;
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(button)).toBe(false);
  };

  it("names the admissions region by heading and allows programmatic focus outside tab order", async () => {
    await mount(seatUrl);
    const frame = byTestId("settings-seat") as HTMLElement;
    const heading = document.getElementById(frame.getAttribute("aria-labelledby") ?? "");
    expect(heading?.textContent).toBe(jaJobs.settingsTab.seatHeading);
    expect(frame.getAttribute("role")).toBe("group");
    expect(frame.matches("[data-list-frame][tabindex='-1']")).toBe(true);
    frame.focus();
    expect(document.activeElement).toBe(frame);
  });

  it("marks only the active pause or resume busy, disables alternatives and restores actions after one toast", async () => {
    await mount(seatUrl);
    // The seat's toasts share one dedupeKey: a completion replaces the
    // lingering one in place, so the list reads as the latest alone.
    // The seat's answer, held until the face has been read.
    let release: () => void = () => {};
    actionGate = new Promise((resolve) => {
      release = resolve;
    });

    await click("room-seat-to-on_hold");
    await click("room-seat-confirm-on_hold");
    expect(actionBodies).toEqual([{ intent: "requisition", to: "on_hold" }]);
    expect(byTestId("room-seat-question-on_hold")).toBeNull();
    expectBusy("room-seat-to-on_hold");
    expectHeld("room-seat-to-filled");
    expectHeld("room-seat-to-closed");
    expect(seatToasts()).not.toContain("一時停止にしました。");

    await act(async () => {
      release();
    });
    await flush();
    expect(seatToasts()).toEqual(["一時停止にしました。"]);
    expect(byTestId("settings-seat-state")?.textContent).toContain("一時停止");
    expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(0);
    expectIdle("room-seat-to-open");
    expectIdle("room-seat-to-filled");
    expectIdle("room-seat-to-closed");

    // Reopening is one press: the pressed button itself spins.
    actionGate = new Promise((resolve) => {
      release = resolve;
    });
    await click("room-seat-to-open");
    expect(actionBodies).toHaveLength(2);
    expectBusy("room-seat-to-open");
    expectHeld("room-seat-to-filled");
    await act(async () => {
      release();
    });
    await flush();
    expect(seatToasts()).toEqual(["受付中にしました。"]);
    expectIdle("room-seat-to-on_hold");
  });
});

describe("keeps settings visible on requisition network failure", () => {
  it("keeps the panel with a retryable action and banner without reloading on failed confirmation", async () => {
    await mount(`/jobs/${JOB_ID}/settings?panel=seat`);
    await flush();
    const loadsBefore = loaderRunCount;
    transportDown = true;

    await click("room-seat-to-on_hold");
    await click("room-seat-confirm-on_hold");

    expect(container.textContent).not.toContain(jaCommon.error.backHome);
    expect(byTestId("settings-seat")).not.toBeNull();
    const banner = byTestId("send-failed");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
    // The seat's own button is the retry: the Banner carries no second hand.
    expect(banner?.querySelector("button")).toBeNull();
    expect(loaderRunCount).toBe(loadsBefore);
    expect(byTestId("settings-seat-state")?.textContent).toContain("受付中");

    transportDown = false;
    await click("room-seat-to-on_hold");
    await click("room-seat-confirm-on_hold");
    expect(byTestId("send-failed")).toBeNull();
    expect(byTestId("settings-seat-state")?.textContent).toContain("一時停止");
  });

  it("keeps the question and editor after failed criterion creation and shows only a panel error", async () => {
    await mount();
    await click("doc-aspects-add");
    await typeQuestion("Field work and incident response");
    await act(async () => {
      const select = byTestId("doc-aspects-type") as HTMLSelectElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "text");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Earlier cases leave their toasts in the module-level store: count this one's.
    const addedBefore = toasts().filter((text) => text.includes("を足しました")).length;
    transportDown = true;
    await click("doc-aspects-save");

    expect(byTestId("doc-aspects-card")).not.toBeNull();
    expect((byTestId("doc-aspects-question") as HTMLInputElement).value).toBe(
      "Field work and incident response",
    );
    expect(toasts().filter((text) => text.includes("を足しました"))).toHaveLength(addedBefore);
    expect(rows()).toEqual([]);
    const banner = byTestId("send-failed");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.querySelector("button")).toBeNull();
  });
});
