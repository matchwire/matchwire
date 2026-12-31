// @vitest-environment jsdom
import type { EmployerDecision } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { useEmployerDecideSubmission } from "../employer-decision-card";
import { settle } from "../kept-read.test-helper";
import { toast } from "../ui/toast";
import { InterviewJudgmentCard } from "./interview-judgment-card";
import { settleReturnedFocus } from "../ui/overlay-open-focus.test-helper";

vi.mock("../ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

/**
 * The interview result's toast: a pass records the verdict on the slot and
 * leaves the candidacy where it is — no line joins the staff member's History
 * tab, so the toast is the title alone. A decline composes the declined
 * transition, which the history reads, so its toast keeps the history note.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SLOT_ID = "66666666-6666-4666-8666-666666666666";
const decision = {
  kind: "advance",
  ref: "55555555-5555-4555-8555-555555555555",
  waitingSince: new Date(Date.now() - 86_400_000),
  jobId: "22222222-2222-4222-8222-222222222222",
  addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
  subject: { candidateName: "Taro Candidate", personId: null, jobTitle: "Founding Engineer" },
  state: "interviewing",
  doneSlot: {
    slotId: SLOT_ID,
    candidateVerdict: "continue",
    candidateVerdictAt: new Date("2026-07-03T05:00:00Z"),
  },
} as unknown as EmployerDecision & { kind: "advance" };

let container: HTMLElement;
let root: Root;
let received: Record<string, unknown> | null;

function Seat() {
  const decide = useEmployerDecideSubmission({});
  return <InterviewJudgmentCard decision={decision} decide={decide} disabled={false} />;
}

function mount(): void {
  received = null;
  const router = createMemoryRouter(
    [
      { path: "/", element: <Seat /> },
      {
        path: "/org/decisions",
        action: async ({ request }: { request: Request }) => {
          received = Object.fromEntries((await request.formData()).entries());
          return { ok: true };
        },
      },
    ],
    { initialEntries: ["/"] },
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
}

afterEach(async () => {
  act(() => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();
  vi.mocked(toast).mockClear();
});

function byTestId(testId: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (found === null) throw new Error(`${testId} not mounted`);
  return found;
}

describe("interview result toasts", () => {
  it("shows only the title on approval because it creates no history entry", async () => {
    mount();
    act(() => {
      byTestId("decision-advance-pass").click();
    });
    await settle();
    expect(received).toMatchObject({ kind: "advance", verdictOp: "record", verdict: "passed" });
    expect(toast).toHaveBeenCalledTimes(1);
    const options = vi.mocked(toast).mock.calls[0]?.[0];
    expect(options?.title).toBe("面接の通過を記録しました。");
    expect(options).not.toHaveProperty("description");
  });

  it("keeps the history note on declines that record a transition", async () => {
    mount();
    act(() => {
      byTestId("decision-advance-decline").click();
    });
    act(() => {
      byTestId("decision-decline-kind-requirements_unmet").click();
    });
    await act(async () => {
      byTestId("decision-advance-decline-confirm").click();
    });
    await settle();
    expect(received).toMatchObject({ kind: "advance", verdictOp: "record", verdict: "declined" });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({
      title: "見送りを記録しました",
      description: "決めたことは履歴に残ります。",
    });
  });
});
