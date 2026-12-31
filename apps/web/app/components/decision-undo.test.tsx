// @vitest-environment jsdom
import type { EmployerScheduleDecision } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, Outlet, RouterProvider, useNavigate } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { requestDecisionUndo } from "./decision-undo";
import { DecisionUndoSender } from "./decision-undo-sender";
import { EmployerDecisionCard, useEmployerDecideSubmission } from "./employer-decision-card";
import { Toaster } from "./ui/toast";
import { toastWords } from "../testing/toast-words";

/**
 * The decision-undo channel + resident sender (AC3): undo delivery is
 * independent of the issuing surface — the sender beside the root Toaster
 * owns the fetcher, so a request fires with NO card mounted, a card's undo
 * toast still delivers after the card unmounted (optimistic hide), refusals
 * report in the requesting realm's vocabulary, and back-to-back requests
 * drain serially without losing one.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SLOT_ID = "44444444-4444-4444-8444-444444444444";

const scheduleDecision: EmployerScheduleDecision = {
  kind: "schedule",
  ref: "11111111-1111-4111-8111-111111111111",
  waitingSince: new Date("2026-07-30T10:00:00.000Z"),
  jobId: "22222222-2222-4222-8222-222222222222",
  addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
  subject: { candidateName: "Taro Candidate", personId: null, jobTitle: "Founding Engineer" },
  slots: [{ slotId: SLOT_ID, startsAt: new Date("2026-08-01T10:00:00.000Z"), endsAt: null }],
  cancelled: null,
};

let container: HTMLElement;
let root: Root;
let received: Record<string, unknown>[];
let receivedAt: string[];
let result: { ok: true } | { refused: string };

function createRenderRoot() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
}

function mount(children?: React.ReactNode): void {
  received = [];
  receivedAt = [];
  const decideRoute = (path: string) => ({
    path,
    element: <p data-testid="queue-page" />,
    action: async ({ request }: { request: Request }) => {
      receivedAt.push(new URL(request.url).pathname);
      received.push(Object.fromEntries((await request.formData()).entries()));
      return result;
    },
  });
  result = { ok: true };
  // The sender and Toaster live in a layout ABOVE the pages, as in the real
  // root — they must survive an in-app navigation away from the issuing page.
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <>
            <Outlet />
            <DecisionUndoSender />
            <Toaster />
          </>
        ),
        children: [
          { index: true, element: <>{children}</> },
          decideRoute("decisions"),
          decideRoute("org/decisions"),
        ],
      },
    ],
    { initialEntries: ["/"] },
  );
  createRenderRoot();
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function toastTexts(): string[] {
  return Array.from(container.querySelectorAll("[data-testid='toast']")).map((node) =>
    toastWords(node),
  );
}

// The toast store is module-level and outlives a test, so every reading of
// "what this undo reported" is taken from a mark set after mount.
function expectScheduleCancelledToast(since: number): void {
  const texts = toastTexts().slice(since);
  expect(
    texts.some(
      (text) =>
        text.includes("確定を取り消しました。") &&
        text.includes(
          "この枠はキャンセルになりました。候補者には面談の取り消しをお知らせします。次の日程は、あらためて面談枠を提案してください。",
        ),
    ),
  ).toBe(true);
  expect(texts.some((text) => text.includes("判断は自分の番に戻ります。"))).toBe(false);
}

describe("decision-undo channel and persistent sender (AC3)", () => {
  it("posts to /org/decisions and shows a completion toast without the originating view", async () => {
    mount();
    const mark = toastTexts().length;
    await act(async () => {
      requestDecisionUndo({
        realm: "staff",
        fields: { kind: "schedule", scheduleOp: "cancel", slotId: SLOT_ID },
      });
    });
    expect(received).toEqual([
      { _action: "decide", kind: "schedule", scheduleOp: "cancel", slotId: SLOT_ID },
    ]);
    expect(receivedAt).toEqual(["/org/decisions"]);
    // A cancelled confirmation says what happened to the slot — the schedule
    // card does not come back, so "back on your turn" would be false.
    expectScheduleCancelledToast(mark);
  });

  it("confirms terminal cancellations from history with just a title and no Undo (D-139)", async () => {
    mount();
    const mark = toastTexts().length;
    await act(async () => {
      requestDecisionUndo({
        realm: "staff",
        fields: { kind: "schedule", scheduleOp: "cancel", slotId: SLOT_ID },
        report: "terminal",
      });
    });
    expect(received).toEqual([
      { _action: "decide", kind: "schedule", scheduleOp: "cancel", slotId: SLOT_ID },
    ]);
    expect(toastTexts().slice(mark)).toEqual(["面談を取り消しました。"]);
  });

  it("posts the candidate note unchanged to /decisions and confirms terminal cancellation with just a title (D-139)", async () => {
    mount();
    const mark = toastTexts().length;
    await act(async () => {
      requestDecisionUndo({
        realm: "candidate",
        fields: {
          kind: "slot",
          slotOp: "cancel",
          cancelSlotId: SLOT_ID,
          availabilityNote: "Weekdays after 7 pm",
        },
        report: "terminal",
      });
    });
    expect(receivedAt).toEqual(["/decisions"]);
    expect(received).toEqual([
      {
        _action: "decide",
        kind: "slot",
        slotOp: "cancel",
        cancelSlotId: SLOT_ID,
        availabilityNote: "Weekdays after 7 pm",
      },
    ]);
    expect(toastTexts().slice(mark)).toEqual(["面談を取り消しました。"]);
  });

  it("still returns the turn to the recruiter after undoing a matched candidate decline", async () => {
    mount();
    const mark = toastTexts().length;
    await act(async () => {
      requestDecisionUndo({
        realm: "staff",
        fields: { kind: "matched", op: "undo-pass", ref: "matched-ref" },
      });
    });
    expect(toastTexts().slice(mark)).toEqual(["取り消しました。判断は自分の番に戻ります。"]);
  });

  it("omits history copy when a candidate undoes a decline without recording anything", async () => {
    mount();
    const mark = toastTexts().length;
    await act(async () => {
      requestDecisionUndo({
        realm: "candidate",
        fields: { kind: "match", jobId: "job-1", answer: "undo", undone: "passed" },
      });
    });
    expect(toastTexts().slice(mark)).toEqual(["取り消しました。"]);
  });

  it("includes history copy for reversing candidate interest or canceling a slot", async () => {
    mount();
    const mark = toastTexts().length;
    await act(async () => {
      requestDecisionUndo({
        realm: "candidate",
        fields: { kind: "match", jobId: "job-1", answer: "undo", undone: "interested" },
      });
    });
    await act(async () => {
      requestDecisionUndo({
        realm: "candidate",
        fields: { kind: "slot", slotOp: "respond", respondSlotId: SLOT_ID, response: "declined" },
      });
    });
    const recorded = "取り消しました。取り消しも新しい記録として残ります。";
    expect(toastTexts().slice(mark)).toEqual([recorded, recorded]);
  });

  it("delivers toast undo through the channel after card unmount", async () => {
    mount(<EmployerDecisionCard decision={scheduleDecision} />);
    const mark = toastTexts().length;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[data-testid='decision-schedule-confirm-${SLOT_ID}']`)
        ?.click();
    });
    // The card hid optimistically (the issuing surface is gone)…
    expect(
      container.querySelector(`[data-testid='decision-card-schedule-${scheduleDecision.ref}']`),
    ).toBeNull();
    expect(received).toHaveLength(1);
    // A confirmed slot is a line on the staff member's History tab while it stands.
    expect(toastTexts().at(-1)).toContain("決めたことは履歴に残ります。");
    // …yet the toast's undo action still delivers, through the resident sender.
    const undoAction = container.querySelector<HTMLButtonElement>("[data-testid='toast-action']");
    expect(undoAction?.textContent).toBe("取り消す");
    await act(async () => {
      undoAction?.click();
    });
    expect(received[1]).toEqual({
      _action: "decide",
      kind: "schedule",
      scheduleOp: "cancel",
      slotId: SLOT_ID,
    });
    expectScheduleCancelledToast(mark);
  });

  it("shows refusal errors in the requesting candidate realm", async () => {
    mount();
    result = { refused: "invalid_submission" };
    await act(async () => {
      requestDecisionUndo({
        realm: "candidate",
        fields: { kind: "slot", slotOp: "respond", respondSlotId: SLOT_ID, response: "declined" },
      });
    });
    expect(receivedAt).toEqual(["/decisions"]);
    const errorToast = container.querySelector("[data-testid='toast'][data-variant='error']");
    expect(errorToast?.textContent).toContain("送信内容に不備があります。");
  });

  it("processes undo from standalone details after navigation to the list (AC4)", async () => {
    // The standalone decision detail's exact wiring: the shared submission
    // hook with `onOk: () => navigate("/org/decisions")` — the page (and its
    // fetcher) unmounts right after deciding, while the toast survives.
    function DetailLikePage() {
      const navigate = useNavigate();
      const decide = useEmployerDecideSubmission({ onOk: () => navigate("/org/decisions") });
      return (
        <button
          type="button"
          data-testid="detail-confirm"
          onClick={() =>
            decide(
              { kind: "schedule", scheduleOp: "confirm", slotId: SLOT_ID },
              {
                decidedLabel: "Confirmed",
                entersLog: true,
                undoFields: { kind: "schedule", scheduleOp: "cancel", slotId: SLOT_ID },
              },
            )
          }
        >
          Confirm
        </button>
      );
    }
    mount(<DetailLikePage />);
    const mark = toastTexts().length;
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-testid='detail-confirm']")?.click();
    });
    // The page navigated away — the issuing surface and its fetcher are gone.
    expect(container.querySelector("[data-testid='queue-page']")).not.toBeNull();
    expect(container.querySelector("[data-testid='detail-confirm']")).toBeNull();
    expect(received).toHaveLength(1);
    const undoAction = container.querySelector<HTMLButtonElement>("[data-testid='toast-action']");
    expect(undoAction).not.toBeNull();
    await act(async () => {
      undoAction?.click();
    });
    expect(received[1]).toEqual({
      _action: "decide",
      kind: "schedule",
      scheduleOp: "cancel",
      slotId: SLOT_ID,
    });
    expectScheduleCancelledToast(mark);
  });

  it("delivers consecutive requests serially in order", async () => {
    mount();
    await act(async () => {
      requestDecisionUndo({
        realm: "staff",
        fields: { kind: "schedule", scheduleOp: "cancel", slotId: SLOT_ID },
      });
      requestDecisionUndo({
        realm: "candidate",
        fields: { kind: "slot", slotOp: "respond", respondSlotId: SLOT_ID, response: "accepted" },
      });
    });
    expect(received).toEqual([
      { _action: "decide", kind: "schedule", scheduleOp: "cancel", slotId: SLOT_ID },
      {
        _action: "decide",
        kind: "slot",
        slotOp: "respond",
        respondSlotId: SLOT_ID,
        response: "accepted",
      },
    ]);
    expect(receivedAt).toEqual(["/org/decisions", "/decisions"]);
  });
});
