import { describe, expect, it } from "vitest";
import {
  MESSAGING_REFUSAL_MESSAGES,
  type MessagingRefusalReason,
  MessagingRefusedError,
} from "./messaging";

const REASONS: readonly MessagingRefusalReason[] = [
  "not_participant",
  // The employer side's own fence: not the job's staff, not an admin who can see it.
  "not_thread_staff",
  "not_candidate",
  "not_employer_participant",
  "participant_not_found",
  "message_not_found",
  "thread_not_found",
  "thread_closed",
] as const;

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe("MessagingRefusedError vocabulary", () => {
  it.each(REASONS)(
    "%s: fixed message, stable name/reason, no ticket token, no UUID interpolation",
    (reason) => {
      const error = new MessagingRefusedError(reason);
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe("MessagingRefusedError");
      expect(error.reason).toBe(reason);
      expect(error.message).toBe(MESSAGING_REFUSAL_MESSAGES[reason]);
      expect(error.message).not.toMatch(/MW-\d+/);
      expect(error.message).not.toMatch(UUID_PATTERN);
    },
  );

  it("the message table covers exactly the eight reasons", () => {
    expect(Object.keys(MESSAGING_REFUSAL_MESSAGES).sort()).toEqual([...REASONS].sort());
  });

  const SIDE_REASONS = ["not_candidate", "not_employer_participant"] as const;

  it("the side reasons speak about the thread side alone — no verb, no retired lane", () => {
    for (const reason of SIDE_REASONS) {
      expect(reason in MESSAGING_REFUSAL_MESSAGES, reason).toBe(true);
      expect(MESSAGING_REFUSAL_MESSAGES[reason]).not.toMatch(/counter-request|terms|相談/);
      expect(MESSAGING_REFUSAL_MESSAGES[reason]).toMatch(/thread/);
    }
  });

  it("thread_not_found stays a NAME the not_found display key absorbs — its wording never names a lane", () => {
    expect(MESSAGING_REFUSAL_MESSAGES.thread_not_found).not.toMatch(/counter-request|terms/);
  });
});
