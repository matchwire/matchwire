// @vitest-environment jsdom
import type {
  CandidateDecision,
  CandidateMatchDecision,
  CandidateProposalDecision,
  CandidateSlotDecision,
} from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { DecisionCard, type DecideActionData } from "./decision-card";
import { DecisionUndoSender } from "./decision-undo-sender";
import { Toaster } from "./ui/toast";
import { toastWords } from "../testing/toast-words";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "77777777-7777-4777-8777-777777777777";
const OFFERED_AT = new Date("2026-03-05T03:00:00.000Z");

const roundCard: CandidateMatchDecision = {
  kind: "match",
  ref: JOB_ID,
  waitingSince: new Date("2026-03-01T03:00:00.000Z"),
  subject: { companyName: "Aoba Instruments Ltd.", jobTitle: "SRE" },
  jobId: JOB_ID,
  organizationId: "88888888-8888-4888-8888-888888888888",
  origin: "round",
  proposal: null,
  round: 1,
  position: 0,
  facts: { title: "SRE", summary: null, published: true },
  fit: { salary: "fit", workstyle: "none", occupation: "none", location: "none" },
  draft: null,
  cardId: "5c3a7d1e-2b4f-4a6c-8d9e-0f1a2b3c4d5e",
  saved: false,
};
const arrivedCard: CandidateMatchDecision = { ...roundCard, proposal: { offeredAt: OFFERED_AT } };
const proposalCard: CandidateMatchDecision = {
  ...arrivedCard,
  origin: "proposal",
  round: null,
  position: null,
  waitingSince: OFFERED_AT,
};

let container: HTMLElement;
let root: Root;
let received: Record<string, unknown>[];

function mount(decision: CandidateDecision, result: DecideActionData = { ok: true }): void {
  received = [];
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
          {
            index: true,
            element: (
              <DecisionCard
                decision={decision}
                availabilitySlots={[]}
                timeZone="Asia/Tokyo"
                leadTime={null}
              />
            ),
          },
          {
            path: "decisions",
            element: null,
            action: async ({ request }) => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              return result;
            },
          },
        ],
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

// A date outside the current year is shown with its year.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-06T03:00:00.000Z") });
});
afterEach(() => {
  vi.useRealTimers();
  act(() => {
    root.unmount();
  });
  container.remove();
});

const chip = () =>
  container.querySelector(`[data-testid='decision-card-match-${JOB_ID}-proposal']`);
const toasts = () => Array.from(container.querySelectorAll("[data-testid='toast']"));
async function press(testId: string): Promise<void> {
  await act(async () => {
    container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`)?.click();
  });
}

describe("proposals on matched job cards", () => {
  it("omits the chip and row on cards without proposals", () => {
    mount(roundCard);
    expect(chip()).toBeNull();
    expect(container.querySelector("[data-testid$='-proposal-row']")).toBeNull();
  });

  it("shows the dated incoming proposal after the match chip and before the note field in the current batch", () => {
    mount(arrivedCard);
    expect(chip()?.textContent).toBe("会社から提案が届きました・3/5");
    const fit = container.querySelector(`[data-testid='decision-card-match-${JOB_ID}-fit']`);
    const box = container.querySelector("textarea");
    expect(fit).not.toBeNull();
    expect(box).not.toBeNull();
    const after = (a: Element | null, b: Element | null) =>
      a !== null &&
      b !== null &&
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(after(fit, chip())).toBe(true);
    expect(after(chip(), box)).toBe(true);
  });

  it("shows the dated company proposal on cards outside the batch", () => {
    mount(proposalCard);
    expect(chip()?.textContent).toBe("会社からの提案・3/5");
  });

  // The VRT mask covers the chip's row rather than the chip (the chip's width
  // follows the date's digit count), so the chip must sit directly inside the
  // `<p>` the mask names — a wrapper between them would leave the mask over an
  // empty row and the chip's digits in the shot.
  it("places the chip directly inside the full-width proposal-row paragraph", () => {
    mount(proposalCard);
    const row = chip()?.parentElement;
    expect(row?.tagName).toBe("P");
    expect(row?.getAttribute("data-testid")).toBe(`decision-card-match-${JOB_ID}-proposal-row`);
    expect(container.querySelectorAll("[data-testid$='-proposal-row']")).toHaveLength(1);
  });

  it("confirms mutual interest without Undo when the acknowledgement indicates a match", async () => {
    mount(proposalCard, { ok: true, mutual: true, final: true });
    await press("decision-match-interest");
    expect(received).toEqual([
      { _action: "decide", kind: "match", jobId: JOB_ID, answer: "interested" },
    ]);
    const toast = toasts().at(-1);
    expect(toastWords(toast)).toContain(
      "Aoba Instruments Ltd.と両想いになりました。チャットが開きます。",
    );
    expect(toast?.querySelector("[data-testid='toast-action']")).toBeNull();
  });

  it("uses the mutual interest acknowledgement even when the proposal arrived after rendering", async () => {
    mount(roundCard, { ok: true, mutual: true, final: true });
    await press("decision-match-interest");
    expect(toastWords(toasts().at(-1))).toContain("Aoba Instruments Ltd.と両想いになりました。");
    expect(toasts().at(-1)?.querySelector("[data-testid='toast-action']")).toBeNull();
  });

  it("omits Undo after declining a proposal but allows it on cards without proposals", async () => {
    mount(arrivedCard, { ok: true, final: true });
    await press("decision-match-pass");
    const passed = toasts().at(-1);
    expect(passed?.textContent).toContain("Aoba Instruments Ltd.の求人を見送りました");
    expect(passed?.querySelector("[data-testid='toast-action']")).toBeNull();
    act(() => {
      root.unmount();
    });
    container.remove();

    mount(roundCard, { ok: true });
    await press("decision-match-pass");
    const plain = toasts().at(-1);
    expect(plain?.textContent).toContain("Aoba Instruments Ltd.の求人を見送りました");
    expect(plain?.querySelector("[data-testid='toast-action']")).not.toBeNull();
  });
});

/**
 * The toast's history note rides only an answer that puts a line on the
 * person's History tab: a pass — on a match card, with or without a proposal,
 * and on terms independent of any job posting — adds nothing there, so its
 * toast is the title alone, and undoing it reports the title alone.
 */
describe("mentions history only for responses that create history entries", () => {
  const NOTE = "履歴に残ります。";
  // The toast store is module-level and outlives a test: every reading is of
  // the toasts raised since THIS test mounted, never an earlier test's.
  let mark = 0;
  const mountFresh = (...args: Parameters<typeof mount>): void => {
    mount(...args);
    mark = toasts().length;
  };
  const raised = () => toasts().slice(mark);
  async function pressLastUndo(): Promise<void> {
    await act(async () => {
      raised().at(-1)?.querySelector<HTMLButtonElement>("[data-testid='toast-action']")?.click();
    });
  }
  const termsSeat: CandidateProposalDecision = {
    kind: "proposal",
    ref: "88888888-8888-4888-8888-888888888888",
    waitingSince: OFFERED_AT,
    subject: { companyName: "Aoba Instruments Ltd.", jobTitle: null },
    terms: {
      agreementId: "99999999-9999-4999-8999-999999999999",
      offeredAt: OFFERED_AT,
      answer: null,
    },
  };
  const SLOT_ID = "66666666-6666-4666-8666-666666666666";
  const slotSeat: CandidateSlotDecision = {
    kind: "slot",
    ref: "55555555-5555-4555-8555-555555555555",
    waitingSince: OFFERED_AT,
    subject: { companyName: "Aoba Instruments Ltd.", jobTitle: "SRE" },
    agreementId: null,
    slots: [{ slotId: SLOT_ID, startsAt: new Date("2026-03-09T01:00:00.000Z"), endsAt: null }],
  };

  it("shows only the title after declining a match with a proposal", async () => {
    mountFresh(arrivedCard, { ok: true, final: true });
    await press("decision-match-pass");
    expect(toastWords(raised().at(-1))).toBe("Aoba Instruments Ltd.の求人を見送りました");
  });

  it("shows the title and Undo for declines without proposals and only the title after undo", async () => {
    mountFresh(roundCard);
    await press("decision-match-pass");
    const passed = raised().at(-1);
    expect(passed?.textContent).toContain("Aoba Instruments Ltd.の求人を見送りました");
    expect(passed?.textContent).not.toContain(NOTE);
    await pressLastUndo();
    expect(received.at(-1)).toEqual({
      _action: "decide",
      kind: "match",
      jobId: JOB_ID,
      answer: "undo",
      undone: "passed",
    });
    expect(toastWords(raised().at(-1))).toBe("取り消しました。");
  });

  it("retains the history notice for interest and its reversal", async () => {
    mountFresh(roundCard);
    await press("decision-match-interest");
    expect(toastWords(raised().at(-1))).toContain(NOTE);
    await pressLastUndo();
    expect(received.at(-1)).toMatchObject({ answer: "undo", undone: "interested" });
    expect(toastWords(raised().at(-1))).toBe(
      "取り消しました。取り消しも新しい記録として残ります。",
    );
  });

  it("shows only a title for declining job-independent terms and includes the history notice for interest", async () => {
    mountFresh(termsSeat);
    await press("decision-proposal-pass-terms");
    expect(toastWords(raised().at(-1))).toBe(
      "Aoba Instruments Ltd.の求人によらない条件を見送ったと記録しました",
    );
    act(() => {
      root.unmount();
    });
    container.remove();

    mountFresh(termsSeat);
    await press("decision-proposal-interested-terms");
    expect(toastWords(raised().at(-1))).toContain(NOTE);
  });

  it("retains the history notice after choosing an interview slot", async () => {
    mountFresh(slotSeat);
    await press(`decision-slot-choose-${SLOT_ID}`);
    expect(toastWords(raised().at(-1))).toContain("枠を選びました");
    expect(toastWords(raised().at(-1))).toContain(NOTE);
  });
});
