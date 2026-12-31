// @vitest-environment jsdom
import type { EngagementTimeline } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { getDecisionUndoQueue, takeDecisionUndo } from "../components/decision-undo";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/engagement-detail";
import EngagementDetailPage from "./engagement-detail";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const SLOT_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function timelineFixture(): EngagementTimeline {
  return {
    jobId: JOB_ID,
    companyName: "Acme Ltd.",
    job: { title: "Founding Engineer", summary: "Build the marketplace.", published: true },
    via: "conversation",
    ended: false,
    shareEndsAt: null,
    stage: "meeting",
    nextActor: "you",
    threadId: null,
    candidacyId: "33333333-3333-4333-8333-333333333333",
    candidacyState: "interviewing",
    appliedAt: null,
    confirmedSlot: {
      id: SLOT_ID,
      startsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
      endsAt: null,
      candidateVerdict: null,
      candidateVerdictAt: null,
      employerVerdict: null,
      employerVerdictAt: null,
      employerContact: null,
    },
    cancelledInterview: null,
    entries: [],
  };
}

let container: HTMLElement;
let root: Root;

function mount(): void {
  const loaderData = {
    metaTitle: "In progress — matchwire",
    timeline: timelineFixture(),
    timeZone: "Asia/Tokyo",
    materialRoom: null,
    residualMaterials: false,
    residualContacts: false,
    graceRunning: false,
    pairClosed: false,
  };
  const Stub = createRoutesStub([
    {
      path: "/engagements/:jobId",
      Component: () => (
        <EngagementDetailPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={[`/engagements/${JOB_ID}`]} />
      </I18nextProvider>,
    );
  });
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  // Drain what a test left on the channel so the next one reads its own.
  while (takeDecisionUndo() !== undefined) {
    // drained
  }
});

const byTestId = (id: string): HTMLElement => {
  const node = container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (node === null) throw new Error(`missing ${id}`);
  return node;
};
const queryTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);

async function click(id: string): Promise<void> {
  await act(async () => byTestId(id).click());
}

async function type(id: string, value: string): Promise<void> {
  await setInputValue(byTestId(id) as HTMLInputElement, value);
}

describe("interview cancellation confirmation and time zone field in the room rail", () => {
  it("opens inline confirmation with guidance and controls and clears the field on dismissal", async () => {
    mount();
    expect(queryTestId("engagement-cancel-interview-question")).toBeNull();
    await click("engagement-cancel-interview-open");
    const question = byTestId("engagement-cancel-interview-question").textContent ?? "";
    expect(question).toContain("Acme Ltd.との面談を取り消します");
    expect(question).toContain("元に戻せません");
    expect(question).toContain("次の日程は会社から届きます");
    const note = byTestId("engagement-cancel-interview-note") as HTMLInputElement;
    expect(note.getAttribute("placeholder")).toBe("例: 平日は19時以降、土曜なら午前中");
    expect(note.getAttribute("maxlength")).toBe("256");
    // The line is labelled by its own words (the ARIA name).
    expect(container.querySelector(`label[for="${note.id}"]`)?.textContent).toBe(
      "都合のいい時間帯(任意)",
    );
    expect(container.textContent).toContain("入力した内容はそのまま会社に届き");
    await type("engagement-cancel-interview-note", "Weekdays after 7 pm");
    expect(note.value).toBe("Weekdays after 7 pm");

    // “Cancel”: closed, nothing published, and the line forgotten.
    const dismiss = container.querySelector<HTMLElement>("[data-confirm-cancel]");
    expect(dismiss?.textContent).toBe("やめる");
    await act(async () => dismiss?.click());
    expect(queryTestId("engagement-cancel-interview-question")).toBeNull();
    expect(getDecisionUndoQueue()).toEqual([]);
    await click("engagement-cancel-interview-open");
    expect((byTestId("engagement-cancel-interview-note") as HTMLInputElement).value).toBe("");
  });

  it("submits slotOp=cancel with trimmed text and terminal reporting through decision-undo and closes confirmation", async () => {
    mount();
    await click("engagement-cancel-interview-open");
    await type("engagement-cancel-interview-note", "  Saturday mornings  ");
    await click("engagement-cancel-interview-confirm");
    expect(getDecisionUndoQueue()).toEqual([
      {
        realm: "candidate",
        fields: {
          kind: "slot",
          slotOp: "cancel",
          cancelSlotId: SLOT_ID,
          availabilityNote: "Saturday mornings",
        },
        report: "terminal",
      },
    ]);
    expect(queryTestId("engagement-cancel-interview-question")).toBeNull();
  });

  it("omits the message field when empty", async () => {
    mount();
    await click("engagement-cancel-interview-open");
    await click("engagement-cancel-interview-confirm");
    expect(getDecisionUndoQueue()).toEqual([
      {
        realm: "candidate",
        fields: { kind: "slot", slotOp: "cancel", cancelSlotId: SLOT_ID },
        report: "terminal",
      },
    ]);
  });
});
