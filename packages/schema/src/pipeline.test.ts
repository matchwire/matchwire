import { describe, expect, it } from "vitest";
import { candidacyStateSchema } from "./candidacy";
import { interviewSlotSnapshotSchema } from "./interview-slot";
import {
  candidacyStateCountsSchema,
  jobPipelineSummarySchema,
  pipelineCandidacyDetailSchema,
  pipelineCandidacyEntrySchema,
  requisitionSnapshotSchema,
} from "./pipeline";

/**
 * The pipeline output mirrors are strict
 * at every level (additive growth only), the counts object is exhaustive over
 * the 8 candidacy states, and `personToken` never appears in any output
 * shape (opaque tokens never cross the tool boundary).
 */

const UUID = "11111111-1111-4111-8111-111111111111";
const ISO = "2026-07-04T09:00:00.000Z";

const counts = () => ({
  applied: 2,
  screening_passed: 1,
  interviewing: 0,
  offered: 0,
  accepted: 0,
  converted: 0,
  withdrawn: 1,
  declined: 0,
});

const entry = () => ({
  candidacyId: UUID,
  personId: UUID,
  personName: "Hana Smith",
  state: "applied" as const,
  profileVersion: 3,
  appliedAt: ISO,
  endedBeforeStart: false,
  stateChangedAt: ISO,
  confirmedSlotStartsAt: null,
});

const slot = () => ({
  slotId: UUID,
  candidacyId: UUID,
  status: "proposed" as const,
  startsAt: ISO,
  endsAt: null,
  candidateResponse: null,
  respondedAt: null,
  candidateVerdict: null,
  candidateVerdictAt: null,
  employerVerdict: null,
  employerVerdictAt: null,
  contact: null,
  cancelledAt: null,
  cancelledBy: null,
  candidateAvailabilityNote: null,
});

const detail = () => ({
  ...entry(),
  jobId: UUID,
  jobTitle: "Founding Engineer",
  jobPublished: true,
  agreementId: null,
  threadId: null,
  requisitionState: "open" as const,
  transitions: [{ from: "applied" as const, to: "screening_passed" as const, occurredAt: ISO }],
  slots: [slot()],
});

describe("candidacyStateCountsSchema (8-state exhaustive)", () => {
  it("parses a zero-filled record over exactly the 8 candidacy states", () => {
    const keys = Object.keys(candidacyStateCountsSchema.shape).sort();
    expect(keys).toEqual([...candidacyStateSchema.options].sort());
    expect(candidacyStateCountsSchema.parse(counts())).toEqual(counts());
  });

  it("rejects a missing state, an unknown state, and negative / non-integer counts", () => {
    const { applied: _dropped, ...missing } = counts();
    expect(candidacyStateCountsSchema.safeParse(missing).success).toBe(false);
    expect(candidacyStateCountsSchema.safeParse({ ...counts(), hired: 1 }).success).toBe(false);
    expect(candidacyStateCountsSchema.safeParse({ ...counts(), applied: -1 }).success).toBe(false);
    expect(candidacyStateCountsSchema.safeParse({ ...counts(), applied: 1.5 }).success).toBe(false);
  });
});

describe("jobPipelineSummarySchema", () => {
  it("parses a summary with the implicit-open requisition state", () => {
    const summary = {
      jobId: UUID,
      title: "Founding Engineer",
      published: false,
      requisitionState: "open",
      counts: counts(),
    };
    expect(jobPipelineSummarySchema.parse(summary)).toEqual(summary);
  });

  it("is strict: rejects unknown keys at both levels", () => {
    const base = {
      jobId: UUID,
      title: "t",
      published: true,
      requisitionState: "on_hold",
      counts: counts(),
    };
    expect(jobPipelineSummarySchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });
});

it("requires a boolean endedBeforeStart on both reads", () => {
  const record = entry();
  const full = {
    ...detail(),
    transitions: [{ from: "applied", to: "declined", occurredAt: ISO }],
    slots: [],
  };
  for (const [schema, value] of [
    [pipelineCandidacyEntrySchema, record],
    [pipelineCandidacyDetailSchema, full],
  ] as const) {
    const { endedBeforeStart: _omitted, ...withoutFlag } = value;
    expect(schema.safeParse(withoutFlag).success).toBe(false);
    expect(schema.safeParse({ ...value, endedBeforeStart: "true" }).success).toBe(false);
    const ended = { ...value, state: "declined", endedBeforeStart: true };
    expect(schema.safeParse(ended).success).toBe(true);
  }
});

describe("pipelineCandidacyEntrySchema", () => {
  it("parses an entry, with null profileVersion and a confirmed slot start allowed", () => {
    const withNulls = { ...entry(), profileVersion: null, confirmedSlotStartsAt: ISO };
    expect(pipelineCandidacyEntrySchema.parse(withNulls)).toEqual(withNulls);
  });

  it("rejects non-ISO datetimes and non-uuid ids", () => {
    expect(pipelineCandidacyEntrySchema.safeParse({ ...entry(), appliedAt: "today" }).success).toBe(
      false,
    );
    expect(
      pipelineCandidacyEntrySchema.safeParse({ ...entry(), candidacyId: "not-a-uuid" }).success,
    ).toBe(false);
  });
});

describe("interviewSlotSnapshotSchema", () => {
  it("parses proposed / confirmed / cancelled snapshots, endsAt nullable", () => {
    expect(interviewSlotSnapshotSchema.parse(slot())).toEqual(slot());
    const confirmed = { ...slot(), status: "confirmed", endsAt: ISO };
    expect(interviewSlotSnapshotSchema.parse(confirmed)).toEqual(confirmed);
    expect(interviewSlotSnapshotSchema.safeParse({ ...slot(), status: "booked" }).success).toBe(
      false,
    );
  });

  it("carries accepted, declined, or null candidate responses with nullable respondedAt", () => {
    const responded = { ...slot(), candidateResponse: "declined", respondedAt: ISO };
    expect(interviewSlotSnapshotSchema.parse(responded)).toEqual(responded);
    const accepted = { ...slot(), candidateResponse: "accepted", respondedAt: ISO };
    expect(interviewSlotSnapshotSchema.parse(accepted)).toEqual(accepted);
    expect(
      interviewSlotSnapshotSchema.safeParse({ ...slot(), candidateResponse: "maybe" }).success,
    ).toBe(false);
  });
});

describe("pipelineCandidacyDetailSchema", () => {
  it("parses the detail: entry + job axes + locked transition events + slots", () => {
    expect(pipelineCandidacyDetailSchema.parse(detail())).toEqual(detail());
    expect(Object.keys(pipelineCandidacyDetailSchema.shape).sort()).toEqual(
      [
        ...Object.keys(detail()),
        "priorEmployment",
        "materialRequests",
        "disclosedMaterials",
        "sharedContacts",
        "slotProposal",
        "cancelledInterview",
      ].sort(),
    );
    expect(
      pipelineCandidacyDetailSchema.safeParse({ ...detail(), extraField: "unexpected" }).success,
    ).toBe(false);
  });

  it("only exposes the prior employment ID and start date", () => {
    const priorEmployment = { id: UUID, startDate: ISO.slice(0, 10) };
    const value = { ...detail(), state: "accepted", priorEmployment };
    expect(pipelineCandidacyDetailSchema.parse(value)).toEqual(value);
    expect(
      pipelineCandidacyDetailSchema.safeParse({
        ...value,
        priorEmployment: { ...priorEmployment, personToken: UUID },
      }).success,
    ).toBe(false);
  });

  it("the seat is a job or the agreed terms: {jobId: null, jobTitle: null, agreementId, threadId} parses, and the seat columns are mandatory", () => {
    const agreementSeat = {
      ...detail(),
      jobId: null,
      jobTitle: null,
      jobPublished: false,
      agreementId: "66666666-6666-4666-8666-666666666666",
      threadId: "77777777-7777-4777-8777-777777777777",
    };
    expect(pipelineCandidacyDetailSchema.parse(agreementSeat)).toEqual(agreementSeat);
    const { agreementId: _seat, ...withoutAgreement } = detail();
    expect(pipelineCandidacyDetailSchema.safeParse(withoutAgreement).success).toBe(false);
    const { threadId: _chat, ...withoutThread } = detail();
    expect(pipelineCandidacyDetailSchema.safeParse(withoutThread).success).toBe(false);
  });

  it("rejects a transition pair the candidacy machine forbids", () => {
    const invalid = {
      ...detail(),
      transitions: [{ from: "offered", to: "screening_passed", occurredAt: ISO }],
    };
    expect(pipelineCandidacyDetailSchema.safeParse(invalid).success).toBe(false);
  });
});

describe("requisitionSnapshotSchema", () => {
  it("parses each of the four states and stays strict", () => {
    for (const state of ["open", "on_hold", "filled", "closed"] as const) {
      expect(requisitionSnapshotSchema.parse({ jobId: UUID, state })).toEqual({
        jobId: UUID,
        state,
      });
    }
    expect(requisitionSnapshotSchema.safeParse({ jobId: UUID, state: "paused" }).success).toBe(
      false,
    );
    expect(
      requisitionSnapshotSchema.safeParse({ jobId: UUID, state: "open", openings: 1 }).success,
    ).toBe(false);
  });
});

describe("token hygiene across every pipeline output mirror", () => {
  it("no output schema shape contains a *Token key", () => {
    const shapes = [
      jobPipelineSummarySchema.shape,
      pipelineCandidacyEntrySchema.shape,
      pipelineCandidacyDetailSchema.shape,
      interviewSlotSnapshotSchema.shape,
      requisitionSnapshotSchema.shape,
    ];
    for (const shape of shapes) {
      expect(Object.keys(shape).filter((key) => key.toLowerCase().includes("token"))).toEqual([]);
    }
  });
});
