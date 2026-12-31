import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CANDIDATE_DECISION_KINDS } from "./candidate-decision";
import { INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH } from "./interview-slot";
import {
  type DecisionAddressee,
  EMPLOYER_DECIDE_KINDS,
  EMPLOYER_DECISION_KINDS,
  type EmployerDecision,
  employerDecidedRecordSchema,
  employerDecidedRecordsPageSchema,
  employerDecisionKindSchema,
  employerDecisionSchema,
  employerDecisionsPageSchema,
  employerDecisionsTopSchema,
  type NonEmptyArray,
} from "./employer-decision";

const subjectPersonId = randomUUID();
const subject = {
  candidateName: "Taro Decision",
  personId: subjectPersonId,
  jobTitle: "Founding Engineer",
};
const addressees = [{ personId: randomUUID(), name: "Hana Recruiter" }] as const;

const scheduleDecision = {
  kind: "schedule",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-01T09:00:00Z"),
  jobId: randomUUID(),
  addressees,
  subject,
  slots: [
    { slotId: randomUUID(), startsAt: new Date("2026-07-20T02:00:00Z"), endsAt: null },
    {
      slotId: randomUUID(),
      startsAt: new Date("2026-07-21T02:00:00Z"),
      endsAt: new Date("2026-07-21T03:00:00Z"),
    },
  ],
  // The confirm shape: no cancelled interview stands behind it.
  cancelled: null,
} as const;

/** The no-schedule shape (D-139): no slot stands, the last confirmed interview was cancelled. */
const noScheduleDecision = {
  ...scheduleDecision,
  slots: [],
  cancelled: {
    startsAt: new Date("2026-07-16T03:00:00Z"),
    cancelledAt: new Date("2026-07-11T01:00:00Z"),
    cancelledBy: "candidate",
    actorName: null,
    candidateAvailabilityNote: "Weekdays between noon and 2 pm",
  },
} as const;

const replyDecision = {
  kind: "reply",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-03T09:00:00Z"),
  jobId: null,
  addressees,
  subject: { candidateName: "Taro Decision", personId: subjectPersonId, jobTitle: null },
  latestMessageAt: new Date("2026-07-03T09:00:00Z"),
  preview: "Thank you for the proposal. One question…",
} as const;

const advanceDecision = {
  kind: "advance",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-04T09:00:00Z"),
  jobId: randomUUID(),
  addressees: [...addressees, { personId: randomUUID(), name: "Hajime Hoshino" }],
  subject,
  state: "applied",
  doneSlot: null,
  // Zero keeps the two actions inline.
  docAspectCount: 0,
  evaluationProgress: null,
} as const;

const interviewingAdvanceDecision = {
  ...advanceDecision,
  ref: randomUUID(),
  state: "interviewing",
  doneSlot: {
    slotId: randomUUID(),
    candidateVerdict: "continue",
    candidateVerdictAt: new Date("2026-07-03T05:00:00Z"),
  },
  evaluationProgress: { evaluated: 1, total: 3 },
} as const;

const evaluateDecision = {
  kind: "evaluate",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-05T09:00:00Z"),
  jobId: randomUUID(),
  addressees,
  // No single candidate: the whole person facet is null, id included.
  subject: { candidateName: null, personId: null, jobTitle: "Founding Engineer" },
  itemCount: 3,
  evaluatedCount: 1,
} as const;

const matchedDecision = {
  kind: "matched",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-06T09:00:00Z"),
  jobId: randomUUID(),
  addressees,
  subject,
  identified: true,
  origin: { kind: "matched", at: new Date("2026-07-06T09:00:00Z") },
  interestArrivedAt: null,
  note: null,
  fit: { salary: "fit", workstyle: "near", occupation: "out", location: "none" },
} as const;

describe("employerDecisionKindSchema", () => {
  it("accepts exactly the five kinds of decisions for staff", () => {
    expect(EMPLOYER_DECISION_KINDS).toEqual([
      "schedule",
      "reply",
      "advance",
      "evaluate",
      "matched",
    ]);
    for (const kind of EMPLOYER_DECISION_KINDS) {
      expect(employerDecisionKindSchema.parse(kind)).toBe(kind);
    }
    // Candidates and staff have separate sets of decisions.
    expect(employerDecisionKindSchema.safeParse("slot").success).toBe(false);
    expect(employerDecisionKindSchema.safeParse("consult").success).toBe(false);
    expect(employerDecisionKindSchema.safeParse("unknown").success).toBe(false);
    expect(employerDecisionKindSchema.safeParse("meet").success).toBe(false);
  });
});

describe("EMPLOYER_DECIDE_KINDS — the staff boundary's decide vocabulary", () => {
  it("is a subset of the kinds and shares no word with the candidate realm (/org/decisions accepts these alone; the /decisions fork reads the kind alone)", () => {
    for (const kind of EMPLOYER_DECIDE_KINDS) {
      expect(EMPLOYER_DECISION_KINDS).toContain(kind);
    }
    // An evaluation is answered on its own page, so it alone is not decided here.
    const decided = new Set<string>(EMPLOYER_DECIDE_KINDS);
    const candidate = new Set<string>(CANDIDATE_DECISION_KINDS);
    expect(EMPLOYER_DECISION_KINDS.filter((kind) => candidate.has(kind))).toEqual([]);
    expect(EMPLOYER_DECISION_KINDS.filter((kind) => !decided.has(kind))).toEqual(["evaluate"]);
    // The candidate's match kind and the employer's matched kind are different words.
    expect(EMPLOYER_DECIDE_KINDS).toContain("matched");
  });
});

describe("employerDecisionSchema", () => {
  it("parses a matched decision — origin, the arrived interest, the note, the four-axis fit — and refuses the search origin's chip words outside the pair", () => {
    expect(employerDecisionSchema.parse(matchedDecision)).toEqual(matchedDecision);
    const arrived = {
      ...matchedDecision,
      identified: false,
      origin: { kind: "expressed_interest", at: new Date("2026-07-05T09:00:00Z") },
      interestArrivedAt: new Date("2026-07-06T09:00:00Z"),
      note: "I am interested in your infrastructure.",
    };
    expect(employerDecisionSchema.parse(arrived)).toEqual(arrived);
    expect(
      employerDecisionSchema.safeParse({
        ...matchedDecision,
        origin: { kind: "proposed", at: new Date() },
      }).success,
    ).toBe(false);
    expect(
      employerDecisionSchema.safeParse({ ...matchedDecision, fit: { salary: "fit" } }).success,
    ).toBe(false);
    expect(employerDecisionSchema.safeParse({ ...matchedDecision, addressees: [] }).success).toBe(
      false,
    );
  });

  it("parses one fixture row of each kind", () => {
    for (const decision of [
      scheduleDecision,
      replyDecision,
      advanceDecision,
      interviewingAdvanceDecision,
      evaluateDecision,
    ]) {
      expect(employerDecisionSchema.parse(decision)).toEqual(decision);
    }
  });

  it("advance carries a null pending candidate verdict and requires the slot anchor for doneSlot", () => {
    const undecided = {
      ...interviewingAdvanceDecision,
      doneSlot: {
        ...interviewingAdvanceDecision.doneSlot,
        candidateVerdict: null,
        candidateVerdictAt: null,
      },
    };
    expect(employerDecisionSchema.parse(undecided)).toEqual(undecided);
    const { slotId: _dropped, ...slotless } = interviewingAdvanceDecision.doneSlot;
    expect(
      employerDecisionSchema.safeParse({ ...interviewingAdvanceDecision, doneSlot: slotless })
        .success,
    ).toBe(false);
  });

  it("legacy payloads default docAspectCount to zero and evaluationProgress to null", () => {
    const { docAspectCount: _absent, evaluationProgress: _none, ...legacy } = advanceDecision;
    expect(employerDecisionSchema.parse(legacy)).toEqual(advanceDecision);
    expect(
      employerDecisionSchema.safeParse({ ...advanceDecision, docAspectCount: -1 }).success,
    ).toBe(false);
    // Return null for zero requests to avoid showing 0/0.
    expect(
      employerDecisionSchema.safeParse({
        ...interviewingAdvanceDecision,
        evaluationProgress: { evaluated: 0, total: 0 },
      }).success,
    ).toBe(false);
  });

  it("refuses an unknown kind and a kind/payload mismatch", () => {
    expect(employerDecisionSchema.safeParse({ ...advanceDecision, kind: "consult" }).success).toBe(
      false,
    );
    // A schedule decision must carry slots — the advance payload does not.
    expect(employerDecisionSchema.safeParse({ ...advanceDecision, kind: "schedule" }).success).toBe(
      false,
    );
  });

  it("locks the addressees type non-empty at compile time, not only at runtime", () => {
    type Addressees = EmployerDecision["addressees"];
    // Compiles iff the inferred type extends NonEmptyArray.
    const nonEmpty: NonEmptyArray<DecisionAddressee> = {} as unknown as Addressees;
    // @ts-expect-error — an empty array is not constructible as addressees.
    const empty: Addressees = [];
    void nonEmpty;
    void empty;
  });

  it("all decision types reject empty addressees", () => {
    for (const decision of [scheduleDecision, replyDecision, advanceDecision, evaluateDecision]) {
      expect(employerDecisionSchema.safeParse({ ...decision, addressees: [] }).success).toBe(false);
    }
  });

  it("a schedule decision is exactly one of two shapes: slots to confirm, or the cancelled interview with none — neither, and both, refuse", () => {
    // The confirm shape parses as before, and an older wire without the
    // `cancelled` key still parses to the same shape.
    const { cancelled: _absent, ...olderWire } = scheduleDecision;
    expect(employerDecisionSchema.parse(olderWire)).toEqual(scheduleDecision);
    // The no-schedule shape parses whole — the fact, the side, the words.
    expect(employerDecisionSchema.parse(noScheduleDecision)).toEqual(noScheduleDecision);
    expect(
      employerDecisionSchema.parse({
        ...noScheduleDecision,
        cancelled: {
          ...noScheduleDecision.cancelled,
          cancelledBy: "employer",
          actorName: "Minoru Sato",
          candidateAvailabilityNote: null,
        },
      }).kind,
    ).toBe("schedule");
    // Neither shape: an empty slot list with nothing cancelled.
    expect(
      employerDecisionSchema.safeParse({ ...scheduleDecision, slots: [], cancelled: null }).success,
    ).toBe(false);
    // Both shapes at once.
    expect(
      employerDecisionSchema.safeParse({
        ...noScheduleDecision,
        slots: scheduleDecision.slots,
      }).success,
    ).toBe(false);
    // The side is the closed vocabulary; the words keep the slot note's ceiling.
    expect(
      employerDecisionSchema.safeParse({
        ...noScheduleDecision,
        cancelled: { ...noScheduleDecision.cancelled, cancelledBy: "coordinator" },
      }).success,
    ).toBe(false);
    expect(
      employerDecisionSchema.safeParse({
        ...noScheduleDecision,
        cancelled: {
          ...noScheduleDecision.cancelled,
          candidateAvailabilityNote: "a".repeat(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH + 1),
        },
      }).success,
    ).toBe(false);
  });

  it("subject.personId is the nullable uuid door key: uuid and null pass, garbage and absence refuse", () => {
    // The advance fixture round-trips its uuid; evaluate its null.
    expect(employerDecisionSchema.parse(advanceDecision).subject.personId).toBe(subjectPersonId);
    expect(employerDecisionSchema.parse(evaluateDecision).subject.personId).toBeNull();
    const garbage = {
      ...advanceDecision,
      subject: { ...subject, personId: "not-a-uuid" },
    };
    expect(employerDecisionSchema.safeParse(garbage).success).toBe(false);
    const { personId: _dropped, ...withoutPersonId } = subject;
    expect(
      employerDecisionSchema.safeParse({ ...advanceDecision, subject: withoutPersonId }).success,
    ).toBe(false);
    // Compile-level pin: the field is `string | null`, never optional.
    const personId: EmployerDecision["subject"]["personId"] = null;
    void personId;
  });
});

describe("employerDecisionsTopSchema", () => {
  it("holds one bucket per kind, matched included, each with its total", () => {
    const top = {
      schedule: { entries: [scheduleDecision], totalCount: 1 },
      reply: { entries: [replyDecision], totalCount: 4 },
      advance: { entries: [advanceDecision], totalCount: 1 },
      evaluate: { entries: [evaluateDecision], totalCount: 1 },
      matched: { entries: [matchedDecision], totalCount: 12 },
    };
    expect(employerDecisionsTopSchema.parse(top)).toEqual(top);
    const { matched: _matched, ...missing } = top;
    expect(employerDecisionsTopSchema.safeParse(missing).success).toBe(false);
    const extra = { ...top, meet: { entries: [], totalCount: 0 } };
    expect(employerDecisionsTopSchema.safeParse(extra).success).toBe(false);
  });
});

describe("employer decision page shape", () => {
  it("parses a mixed page and refuses a page without entries", () => {
    const page = {
      entries: [scheduleDecision, replyDecision, advanceDecision, evaluateDecision],
    };
    expect(employerDecisionsPageSchema.parse(page)).toEqual(page);
    expect(employerDecisionsPageSchema.parse({ entries: [] })).toEqual({ entries: [] });
    expect(employerDecisionsPageSchema.safeParse({}).success).toBe(false);
  });
});

describe("employerDecidedRecordsPageSchema", () => {
  it("carries the log's total, and refuses a page without one or with a negative one", () => {
    const page = { entries: [], total: 0 };
    expect(employerDecidedRecordsPageSchema.parse(page)).toEqual(page);
    expect(employerDecidedRecordsPageSchema.safeParse({ entries: [] }).success).toBe(false);
    for (const total of [-1, 1.5]) {
      expect(employerDecidedRecordsPageSchema.safeParse({ ...page, total }).success).toBe(false);
    }
  });
});

describe("employerDecidedRecordSchema", () => {
  const base = {
    decidedAt: new Date("2026-07-07T09:00:00Z"),
    decidedByName: "Hana Recruiter",
    agreementId: null,
    subject,
  };

  it("carries the agreement of a record on the agreed terms, null on a job's seat, and refuses an absent one (ADR-0229)", () => {
    const onJob = {
      recordType: "advance",
      ref: randomUUID(),
      ...base,
      outcome: "declined",
    } as const;
    expect(employerDecidedRecordSchema.parse(onJob)).toEqual(onJob);
    const advanceOnAgreement = { ...onJob, agreementId: randomUUID() } as const;
    expect(employerDecidedRecordSchema.parse(advanceOnAgreement)).toEqual(advanceOnAgreement);
    const scheduleOnAgreement = {
      recordType: "schedule",
      ref: randomUUID(),
      ...base,
      agreementId: randomUUID(),
      outcome: "confirmed",
      slotStatus: "confirmed",
      interviewStartsAt: new Date("2026-07-10T01:00:00Z"),
    } as const;
    expect(employerDecidedRecordSchema.parse(scheduleOnAgreement)).toEqual(scheduleOnAgreement);
    // An absent agreementId is not a null one — the closed shape refuses it.
    const { agreementId: _dropped, ...withoutSeat } = onJob;
    expect(employerDecidedRecordSchema.safeParse(withoutSeat).success).toBe(false);
  });

  it("parses one record per arm with the arm's own outcome vocabulary", () => {
    const records = [
      { recordType: "advance", ref: randomUUID(), ...base, outcome: "screening_passed" },
      {
        recordType: "schedule",
        ref: randomUUID(),
        ...base,
        outcome: "confirmed",
        slotStatus: "confirmed",
        interviewStartsAt: new Date("2026-07-10T01:00:00Z"),
      },
      // The confirmation's row survives the cancellation with its status
      // now (ADR-0138: an append, never an erasure), and the cancellation
      // the company recorded is its own row at its own instant (D-139).
      {
        recordType: "schedule",
        ref: randomUUID(),
        ...base,
        outcome: "confirmed",
        slotStatus: "cancelled",
        interviewStartsAt: new Date("2026-07-10T01:00:00Z"),
      },
      {
        recordType: "schedule",
        ref: randomUUID(),
        ...base,
        outcome: "cancelled",
        slotStatus: "cancelled",
        interviewStartsAt: new Date("2026-07-10T01:00:00Z"),
      },
      // A batch has no single start time.
      {
        recordType: "schedule",
        ref: randomUUID(),
        ...base,
        outcome: "reproposed",
        slotStatus: null,
        interviewStartsAt: null,
      },
    ] as const;
    for (const record of records) {
      expect(employerDecidedRecordSchema.parse(record)).toEqual(record);
    }
    // Each wrong record changes one thing in a record that parses.
    const [advance, schedule] = records;
    expect(
      employerDecidedRecordSchema.safeParse({ ...schedule, outcome: "screening_passed" }).success,
    ).toBe(false);
    expect(
      employerDecidedRecordSchema.safeParse({ ...advance, recordType: "unknown" }).success,
    ).toBe(false);
  });

  it("carries the slot start on the schedule arm only: the advance arm is closed to it, and the schedule arm refuses its absence", () => {
    expect(
      employerDecidedRecordSchema.safeParse({
        recordType: "advance",
        ref: randomUUID(),
        ...base,
        outcome: "screening_passed",
        interviewStartsAt: new Date("2026-07-10T01:00:00Z"),
      }).success,
    ).toBe(false);
    expect(
      employerDecidedRecordSchema.safeParse({
        recordType: "schedule",
        ref: randomUUID(),
        ...base,
        outcome: "confirmed",
        slotStatus: "confirmed",
      }).success,
    ).toBe(false);
  });

  it("keeps decidedByName honest: null is a legal value, an absent field is not", () => {
    expect(
      employerDecidedRecordSchema.parse({
        recordType: "advance",
        ref: randomUUID(),
        ...base,
        decidedByName: null,
        outcome: "screening_passed",
      }).decidedByName,
    ).toBeNull();
    const { decidedByName: _dropped, ...withoutName } = {
      recordType: "advance" as const,
      ref: randomUUID(),
      ...base,
      outcome: "declined" as const,
    };
    expect(employerDecidedRecordSchema.safeParse(withoutName).success).toBe(false);
  });
});
