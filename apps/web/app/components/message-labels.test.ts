import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  conversationSlotRefusalLabel,
  messageRefusalLabel,
  slotResponseLabel,
  slotStatusLabels,
} from "./message-labels";

const t = jaTestInstance().getFixedT(null, null);

const CONVERSATION_SLOT_REFUSAL_CODES = [
  "conversation_engagement_not_found",
  "pair_not_mutual",
  "candidate_withdrawn",
  "not_accepting",
  "slot_date_order",
  "slot_in_past",
  "slot_not_found",
  "confirmed_slot_conflict",
  "invalid_slot_transition",
  "slot_declined",
  "interview_started",
] as const;

describe("conversationSlotRefusalLabel", () => {
  it("maps every stable code to distinct interview copy without fallback", () => {
    const fallback = t("messages:refusal.fallback");
    const seen = new Set<string>();
    for (const code of CONVERSATION_SLOT_REFUSAL_CODES) {
      const label = conversationSlotRefusalLabel(t, code);
      expect(label, code).not.toBe(fallback);
      expect(label, code).not.toMatch(/refusal\./);
      // Check both prohibited terms in the Japanese labels.
      expect(label, code).not.toContain("面接");
      expect(label, code).not.toContain("カジュアル面談");
      seen.add(label);
    }
    // Every code carries distinct, actionable copy.
    expect(seen.size).toBe(CONVERSATION_SLOT_REFUSAL_CODES.length);
  });

  it("an unknown code degrades to the shared fallback", () => {
    expect(conversationSlotRefusalLabel(t, "no_such_code")).toBe(t("messages:refusal.fallback"));
  });
});

const MESSAGE_ACTION_REFUSAL_CODES = [
  // ThreadWorkstateRefusalReason
  "thread_not_found",
  "assignee_not_found",
  // the messaging seam's reply refusals
  "not_participant",
  "not_thread_staff",
  "not_employer_participant",
  "thread_closed",
] as const;

describe("messageRefusalLabel", () => {
  it("maps every reason the reply/workstate actions can return to its own copy, never the fallback", () => {
    const fallback = t("messages:refusal.fallback");
    const seen = new Set<string>();
    for (const code of MESSAGE_ACTION_REFUSAL_CODES) {
      const label = messageRefusalLabel(t, code);
      expect(label, code).not.toBe(fallback);
      expect(label, code).not.toMatch(/refusal\./);
      seen.add(label);
    }
    expect(seen.size).toBe(MESSAGE_ACTION_REFUSAL_CODES.length);
  });

  it("distinguishes wrong-side from non-participant — a legitimate operator gets the accurate reason", () => {
    expect(messageRefusalLabel(t, "not_employer_participant")).not.toBe(
      messageRefusalLabel(t, "not_participant"),
    );
  });

  it("an unknown code degrades to the shared fallback", () => {
    expect(messageRefusalLabel(t, "no_such_code")).toBe(t("messages:refusal.fallback"));
  });
});

describe("slot status/response labels", () => {
  it("covers the status vocabulary and the three response states", () => {
    const statuses = slotStatusLabels(t);
    expect(statuses.proposed).toBe("提案中");
    expect(statuses.confirmed).toBe("確定");
    expect(statuses.cancelled).toBe("取消済み");
    expect(slotResponseLabel(t, "accepted")).toContain("都合が合う");
    expect(slotResponseLabel(t, "declined")).toContain("都合が悪い");
    expect(slotResponseLabel(t, null)).toContain("応答待ち");
  });
});
