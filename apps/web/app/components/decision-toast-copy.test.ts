import { describe, expect, it } from "vitest";
import {
  CANDIDATE_ANSWER_ENTERS_LOG,
  decisionUndoneCopy,
  EMPLOYER_ANSWER_ENTERS_LOG,
} from "./decision-toast-copy";

function keysWhere(table: Record<string, boolean>, value: boolean): string[] {
  return Object.entries(table)
    .filter(([, entersLog]) => entersLog === value)
    .map(([key]) => key)
    .sort();
}

describe("mentioning history in completion toasts only when the actor gets a history row", () => {
  it("omits history copy for unrecorded candidate actions", () => {
    expect(keysWhere(CANDIDATE_ANSWER_ENTERS_LOG, false)).toEqual([
      "agreementDecline",
      "continueAccept",
      "matchPass",
      "materialDecline",
      "materialShare",
      "termsPass",
    ]);
  });

  it("includes history copy for recorded candidate actions including withdrawal after interview", () => {
    expect(keysWhere(CANDIDATE_ANSWER_ENTERS_LOG, true)).toEqual([
      "agreementProceed",
      "continueWithdraw",
      "matchInterested",
      "slotChoose",
      "slotDeclineAll",
      "termsInterested",
    ]);
  });

  it("omits history copy for recruiter approvals, declined matches and replies", () => {
    expect(keysWhere(EMPLOYER_ANSWER_ENTERS_LOG, false)).toEqual([
      "matchedPass",
      "reply",
      "verdictPassed",
    ]);
  });

  it("records recruiter stage changes, confirmed dates and replacement slots in history", () => {
    expect(keysWhere(EMPLOYER_ANSWER_ENTERS_LOG, true)).toEqual([
      "advance",
      "decline",
      "hire",
      "scheduleConfirm",
      "scheduleRepropose",
    ]);
  });
});

describe("choosing undo confirmation by the actual effect of reversal", () => {
  it("uses slot cancellation wording only when a recruiter undoes schedule confirmation", () => {
    expect(
      decisionUndoneCopy({
        realm: "staff",
        fields: { kind: "schedule", scheduleOp: "cancel", slotId: "slot-1" },
      }),
    ).toBe("staffScheduleCancelled");
    expect(
      decisionUndoneCopy({
        realm: "staff",
        fields: { kind: "matched", op: "undo-pass", ref: "matched-1" },
      }),
    ).toBe("staffReturned");
  });

  it("shows only the title when a candidate undoes a decline", () => {
    expect(
      decisionUndoneCopy({
        realm: "candidate",
        fields: { kind: "match", jobId: "job-1", answer: "undo", undone: "passed" },
      }),
    ).toBe("candidateTitleOnly");
    expect(
      decisionUndoneCopy({
        realm: "candidate",
        fields: { kind: "match", jobId: "job-1", answer: "undo", undone: "interested" },
      }),
    ).toBe("candidateRecorded");
    expect(
      decisionUndoneCopy({
        realm: "candidate",
        fields: { kind: "slot", slotOp: "respond", respondSlotId: "slot-1", response: "declined" },
      }),
    ).toBe("candidateRecorded");
  });

  it("uses role-specific titles alone for terminal interview cancellations (D-139)", () => {
    expect(
      decisionUndoneCopy({
        realm: "candidate",
        fields: { kind: "slot", slotOp: "cancel", cancelSlotId: "slot-1" },
        report: "terminal",
      }),
    ).toBe("candidateInterviewCancelled");
    expect(
      decisionUndoneCopy({
        realm: "staff",
        fields: { kind: "schedule", scheduleOp: "cancel", slotId: "slot-1" },
        report: "terminal",
      }),
    ).toBe("staffInterviewCancelled");
  });

  it("uses different wording for identical payloads from candidates and recruiters", () => {
    expect(
      decisionUndoneCopy({
        realm: "candidate",
        fields: { kind: "schedule", scheduleOp: "cancel", slotId: "slot-1" },
      }),
    ).toBe("candidateRecorded");
  });
});
