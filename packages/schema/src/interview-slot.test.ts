import { describe, expect, it } from "vitest";
import {
  cancelledInterviewOf,
  canTransitionInterviewSlot,
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  INTERVIEW_SLOT_CONTACT_STRING_LIMITS,
  interviewSlotAvailabilityNoteSchema,
  interviewSlotCancelledBySchema,
  interviewSlotContactWriteSchema,
  interviewSlotResponseSchema,
  interviewSlotSnapshotSchema,
  type InterviewSlotStatus,
  interviewSlotStatusSchema,
} from "./interview-slot";
import { JOB_CONTACT_PHONE_MAX_LENGTH, JOB_POSTING_STRING_LIMITS } from "./job";
import { EMAIL_MAX_LENGTH, STRING_SHORT_MAX_LENGTH, stringLimitForPath } from "./string-limits";

/**
 * The slot status vocabulary accepts exactly the 3 statuses, and the transition rule allows
 * exactly proposed→confirmed, proposed→cancelled, confirmed→cancelled.
 * The candidate response vocabulary (accepted/declined) is a
 * mutable attribute, deliberately not a status.
 */

const STATUSES = ["proposed", "confirmed", "cancelled"] as const;

describe("interviewSlotStatusSchema", () => {
  it("accepts exactly the 3 statuses", () => {
    expect(interviewSlotStatusSchema.options).toEqual([...STATUSES]);
  });

  it("rejects arbitrary strings", () => {
    for (const bad of ["", "pending", "PROPOSED", "confirmed ", "done", "42"]) {
      expect(interviewSlotStatusSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("interviewSlotResponseSchema", () => {
  it("accepts exactly accepted and declined", () => {
    expect(interviewSlotResponseSchema.options).toEqual(["accepted", "declined"]);
  });

  it("rejects arbitrary strings — a response is never a status", () => {
    for (const bad of ["", "proposed", "confirmed", "cancelled", "ACCEPTED", "maybe"]) {
      expect(interviewSlotResponseSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("stays disjoint from the status vocabulary (the machine is untouched)", () => {
    for (const response of interviewSlotResponseSchema.options) {
      expect(interviewSlotStatusSchema.safeParse(response).success).toBe(false);
    }
  });
});

describe("interviewSlotCancelledBySchema — the side that cancelled a confirmed interview", () => {
  it("accepts exactly the two sides and stays disjoint from the status and response vocabularies", () => {
    expect(interviewSlotCancelledBySchema.options).toEqual(["candidate", "employer"]);
    for (const bad of ["", "staff", "CANDIDATE", "cancelled", "declined", "system"]) {
      expect(interviewSlotCancelledBySchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("interviewSlotAvailabilityNoteSchema — the candidate's own words beside a decline", () => {
  it("trims, turns an empty string into null, and caps at the short-string budget", () => {
    expect(interviewSlotAvailabilityNoteSchema.parse("  Weekday evenings  ")).toBe(
      "Weekday evenings",
    );
    expect(interviewSlotAvailabilityNoteSchema.parse("")).toBeNull();
    expect(interviewSlotAvailabilityNoteSchema.parse("   ")).toBeNull();
    expect(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH).toBe(STRING_SHORT_MAX_LENGTH);
    expect(
      interviewSlotAvailabilityNoteSchema.parse(
        "€".repeat(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH),
      ),
    ).toHaveLength(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH);
    expect(
      interviewSlotAvailabilityNoteSchema.safeParse(
        "a".repeat(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH + 1),
      ).success,
    ).toBe(false);
  });
});

describe("INTERVIEW_SLOT_TRANSITIONS / canTransitionInterviewSlot", () => {
  it("allows exactly proposed→confirmed, proposed→cancelled, confirmed→cancelled", () => {
    const allowed: Array<[InterviewSlotStatus, InterviewSlotStatus]> = [];
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        if (canTransitionInterviewSlot(from, to)) allowed.push([from, to]);
      }
    }
    expect(allowed).toEqual([
      ["proposed", "confirmed"],
      ["proposed", "cancelled"],
      ["confirmed", "cancelled"],
    ]);
  });
});

describe("interviewSlotContactWriteSchema — the per-interview day-of contact's write boundary (ADR-0217)", () => {
  it("accepts phone only, email only, and both with a note — verbatim", () => {
    for (const contact of [
      { phone: "090-1234-5678" },
      { email: "interviewer@example.com" },
      { phone: "+81 90 1234 5678", email: "interviewer@example.com", note: "Interviewer line" },
    ]) {
      expect(interviewSlotContactWriteSchema.parse(contact)).toEqual(contact);
    }
  });

  it("refuses a note alone with the requiredChannel discriminator — a note names nobody reachable", () => {
    const result = interviewSlotContactWriteSchema.safeParse({ note: "Interviewer" });
    expect(result.success).toBe(false);
    const issue = result.error?.issues.find(
      (candidate) =>
        (candidate as { params?: { requiredChannel?: boolean } }).params?.requiredChannel,
    );
    expect(issue?.path).toEqual(["phone"]);
  });

  it("refuses a malformed email and a phone with letters — the posting's own rules", () => {
    expect(interviewSlotContactWriteSchema.safeParse({ email: "not-an-address" }).success).toBe(
      false,
    );
    expect(interviewSlotContactWriteSchema.safeParse({ phone: "090-ABCD-5678" }).success).toBe(
      false,
    );
    expect(
      interviewSlotContactWriteSchema.safeParse({ phone: "090-1234-5678", note: "  " }).success,
    ).toBe(false);
  });

  it("refuses each field one character over its ceiling and accepts it at the ceiling — the posting's numbers", () => {
    const email = (length: number) => `${"a".repeat(length - "@example.com".length)}@example.com`;
    const cases: Array<[Record<string, string>, Record<string, string>]> = [
      [
        { phone: "1".repeat(JOB_CONTACT_PHONE_MAX_LENGTH) },
        { phone: "1".repeat(JOB_CONTACT_PHONE_MAX_LENGTH + 1) },
      ],
      [{ email: email(EMAIL_MAX_LENGTH) }, { email: email(EMAIL_MAX_LENGTH + 1) }],
      [
        { phone: "1", note: "n".repeat(STRING_SHORT_MAX_LENGTH) },
        { phone: "1", note: "n".repeat(STRING_SHORT_MAX_LENGTH + 1) },
      ],
    ];
    for (const [atCeiling, over] of cases) {
      expect(interviewSlotContactWriteSchema.safeParse(atCeiling).success).toBe(true);
      const result = interviewSlotContactWriteSchema.safeParse(over);
      expect(result.success).toBe(false);
      expect(
        result.error?.issues.some((issue) => /at most \d+ characters/.test(issue.message)),
      ).toBe(true);
    }
  });

  it("resolves the three paths to the posting's contact ceilings — the numbers are one source, the path one level shorter", () => {
    for (const field of ["phone", "email", "note"] as const) {
      const ceiling = stringLimitForPath(INTERVIEW_SLOT_CONTACT_STRING_LIMITS, field);
      expect(ceiling).toBe(stringLimitForPath(JOB_POSTING_STRING_LIMITS, `contact.${field}`));
      expect(ceiling).toBeDefined();
    }
    expect(
      stringLimitForPath(INTERVIEW_SLOT_CONTACT_STRING_LIMITS, "contact.phone"),
    ).toBeUndefined();
    expect(INTERVIEW_SLOT_CONTACT_STRING_LIMITS).toHaveLength(3);
  });
});

describe("interviewSlotSnapshotSchema.contact — the raw statement on the slot's record (ADR-0217)", () => {
  const snapshot = {
    slotId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    candidacyId: "7c9e6679-7425-40de-944b-e07fc1f90ae8",
    status: "proposed",
    startsAt: "2026-08-01T10:00:00.000Z",
    endsAt: null,
    candidateResponse: null,
    respondedAt: null,
    candidateVerdict: null,
    candidateVerdictAt: null,
    employerVerdict: null,
    employerVerdictAt: null,
    cancelledAt: null,
    cancelledBy: null,
    candidateAvailabilityNote: null,
  };

  it("carries the cancellation record and the availability note — each key required (strict), the side from the vocabulary", () => {
    const cancelled = {
      ...snapshot,
      contact: null,
      status: "cancelled",
      cancelledAt: "2026-07-20T10:00:00.000Z",
      cancelledBy: "employer",
      candidateAvailabilityNote: "Weekday evenings",
    };
    expect(interviewSlotSnapshotSchema.parse(cancelled)).toEqual(cancelled);
    expect(
      interviewSlotSnapshotSchema.safeParse({ ...cancelled, cancelledBy: "staff" }).success,
    ).toBe(false);
    const { cancelledBy: _omitted, ...withoutSide } = cancelled;
    expect(interviewSlotSnapshotSchema.safeParse(withoutSide).success).toBe(false);
  });

  it("carries a stated contact verbatim and null for none; the key is required (strict) and a note-only value is refused", () => {
    const contact = { phone: "090-1234-5678", note: "Interviewer line" };
    expect(interviewSlotSnapshotSchema.parse({ ...snapshot, contact }).contact).toEqual(contact);
    expect(interviewSlotSnapshotSchema.parse({ ...snapshot, contact: null }).contact).toBeNull();
    expect(interviewSlotSnapshotSchema.safeParse(snapshot).success).toBe(false);
    expect(
      interviewSlotSnapshotSchema.safeParse({ ...snapshot, contact: { note: "Interviewer" } })
        .success,
    ).toBe(false);
  });
});

describe("cancelledInterviewOf — the one rule for a cancelled interview standing in the schedule's place (D-139)", () => {
  const slot = (
    id: string,
    over: Partial<Parameters<typeof cancelledInterviewOf>[0][number]> = {},
  ) => ({
    id,
    status: "cancelled" as const,
    confirmedAt: new Date("2026-07-01T00:00:00Z"),
    employerVerdict: null,
    cancelledAt: new Date("2026-07-11T00:00:00Z"),
    cancelledBy: "candidate" as const,
    ...over,
  });

  it("the last confirmed slot (latest confirmedAt, id as tie-break) when cancelled with side and instant; null on a live slot, a decided last interview, a missing record, or an ended selection", () => {
    const older = slot("a", {
      confirmedAt: new Date("2026-06-01T00:00:00Z"),
      cancelledBy: "employer",
    });
    expect(cancelledInterviewOf([older, slot("b")], false)?.id).toBe("b");
    expect(cancelledInterviewOf([slot("a"), slot("b")], false)?.id).toBe("b");
    expect(cancelledInterviewOf([slot("b"), slot("a")], false)?.id).toBe("b");
    expect(cancelledInterviewOf([slot("b")], true)).toBeNull();
    expect(cancelledInterviewOf([], false)).toBeNull();
    // A proposed slot, or a confirmed one awaiting the verdict, is live.
    expect(
      cancelledInterviewOf(
        [slot("b"), slot("p", { status: "proposed", confirmedAt: null })],
        false,
      ),
    ).toBeNull();
    expect(
      cancelledInterviewOf(
        [
          slot("b"),
          slot("c", { status: "confirmed", confirmedAt: new Date("2026-08-01T00:00:00Z") }),
        ],
        false,
      ),
    ).toBeNull();
    // A decided confirmed slot after the cancellation: the interview happened.
    expect(
      cancelledInterviewOf(
        [
          slot("b"),
          slot("d", {
            status: "confirmed",
            confirmedAt: new Date("2026-08-01T00:00:00Z"),
            employerVerdict: "passed",
          }),
        ],
        false,
      ),
    ).toBeNull();
    // A cancellation without its record (a withdrawn proposal, the sweep) is no fact.
    expect(cancelledInterviewOf([slot("b", { cancelledBy: null })], false)).toBeNull();
    expect(cancelledInterviewOf([slot("b", { cancelledAt: null })], false)).toBeNull();
  });
});
