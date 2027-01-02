import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_CANDIDACY_STATES,
  PRE_OFFER_CANDIDACY_STATES,
  CANDIDACY_TRANSITIONS,
  candidacyDetailSchema,
  candidacyListEntrySchema,
  candidacySnapshotSchema,
  type CandidacyState,
  type CandidacyStateEdge,
  candidacyStateSchema,
  candidacyTransitionEventSchema,
  canTransitionCandidacy,
  employmentSnapshotSchema,
  TERMINAL_CANDIDACY_STATES,
} from "./candidacy";
import { catchallType, collectObjectDefs } from "./test-helpers";

const ALL_STATES = candidacyStateSchema.options;

/**
 * The rank of an active state in pipeline order; -1 for terminals. The
 * test's independent source of truth: allowed = strictly-forward between
 * actives, any active → withdrawn/declined, and accepted → converted only.
 */
const rank = (state: CandidacyState) =>
  (ACTIVE_CANDIDACY_STATES as readonly CandidacyState[]).indexOf(state);

const specAllows = ({ from, to }: CandidacyStateEdge): boolean => {
  if (rank(from) === -1) return false; // terminals have no outgoing edges
  if (to === "withdrawn" || to === "declined") return true;
  if (to === "converted") return from === "accepted";
  return rank(from) < rank(to); // forward jumps yes, backward/self never
};

describe("candidacy enum gates", () => {
  it("candidacyStateSchema refuses off-vocabulary strings (the eight states are the tool snapshots')", () => {
    for (const bad of ["", "hired", "APPLIED", "screening", "42"]) {
      expect(candidacyStateSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("active + terminal partition the state set in order", () => {
    expect([...ACTIVE_CANDIDACY_STATES, ...TERMINAL_CANDIDACY_STATES]).toEqual([...ALL_STATES]);
  });

  it("PRE_OFFER_CANDIDACY_STATES is the active prefix before offered: interviewing in, offered out", () => {
    const offeredAt = ACTIVE_CANDIDACY_STATES.indexOf("offered");
    expect(offeredAt).toBeGreaterThan(0);
    expect([...PRE_OFFER_CANDIDACY_STATES]).toEqual(ACTIVE_CANDIDACY_STATES.slice(0, offeredAt));
    expect(PRE_OFFER_CANDIDACY_STATES).toContain("interviewing");
    expect(PRE_OFFER_CANDIDACY_STATES).not.toContain("offered");
    expect(PRE_OFFER_CANDIDACY_STATES).not.toContain("accepted");
  });
});

describe("candidacy transition truth table", () => {
  it("canTransitionCandidacy matches the spec-derived predicate over all 8x8 pairs", () => {
    for (const from of ALL_STATES) {
      for (const to of ALL_STATES) {
        expect(canTransitionCandidacy({ from, to }), `${from} -> ${to}`).toBe(
          specAllows({ from, to }),
        );
      }
    }
  });
});

describe("termination property (fast-check)", () => {
  it("any random walk over allowed edges is strictly rank-increasing and reaches a terminal", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_STATES),
        fc.array(fc.nat(), { minLength: ALL_STATES.length, maxLength: ALL_STATES.length }),
        (start, choices) => {
          let current = start;
          for (const choice of choices) {
            const outs = CANDIDACY_TRANSITIONS[current];
            if (outs.length === 0) break;
            const next = outs[choice % outs.length] as CandidacyState;
            // Monotonicity: between active states, rank strictly increases.
            if (rank(current) !== -1 && rank(next) !== -1) {
              expect(rank(next)).toBeGreaterThan(rank(current));
            }
            current = next;
          }
          // The graph has no cycles: 8 steps always suffice to terminate.
          expect(CANDIDACY_TRANSITIONS[current]).toEqual([]);
        },
      ),
    );
  });
});

describe("candidacyTransitionEventSchema", () => {
  const base = { occurredAt: "2026-07-02T10:30:00Z" };

  it("accepts a valid pair with and without actorToken", () => {
    expect(
      candidacyTransitionEventSchema.safeParse({ ...base, from: "applied", to: "withdrawn" })
        .success,
    ).toBe(true);
    expect(
      candidacyTransitionEventSchema.safeParse({
        ...base,
        from: "accepted",
        to: "converted",
        actorToken: "33333333-3333-4333-8333-333333333333",
      }).success,
    ).toBe(true);
  });

  it("rejects from = to", () => {
    for (const state of ALL_STATES) {
      expect(
        candidacyTransitionEventSchema.safeParse({ ...base, from: state, to: state }).success,
        state,
      ).toBe(false);
    }
  });

  it("rejects pairs the transition table forbids", () => {
    expect(
      candidacyTransitionEventSchema.safeParse({ ...base, from: "offered", to: "applied" }).success,
    ).toBe(false);
    expect(
      candidacyTransitionEventSchema.safeParse({ ...base, from: "interviewing", to: "converted" })
        .success,
    ).toBe(false);
    expect(
      candidacyTransitionEventSchema.safeParse({ ...base, from: "withdrawn", to: "applied" })
        .success,
    ).toBe(false);
  });
});

/** A complete snapshot mirror exercising every field. */
const completeSnapshot = {
  candidacyId: "44444444-4444-4444-8444-444444444444",
  jobId: "55555555-5555-4555-8555-555555555555",
  agreementId: null,
  state: "applied",
  profileVersion: 2,
  appliedAt: "2026-07-04T09:00:00.000Z",
  stateChangedAt: "2026-07-04T09:00:00.000Z",
} as const;

it("requires a boolean endedBeforeStart on both reads", () => {
  const record = {
    ...completeSnapshot,
    jobTitle: "Engineer",
    jobPublished: true,
    endedBeforeStart: false,
  };
  const full = {
    ...record,
    threadId: null,
    transitions: [{ from: "applied", to: "declined", occurredAt: record.stateChangedAt }],
    slots: [],
  };
  for (const [schema, value] of [
    [candidacyListEntrySchema, record],
    [candidacyDetailSchema, full],
  ] as const) {
    const { endedBeforeStart: _omitted, ...withoutFlag } = value;
    expect(schema.safeParse(withoutFlag).success).toBe(false);
    expect(schema.safeParse({ ...value, endedBeforeStart: "true" }).success).toBe(false);
    const ended = { ...value, state: "declined", endedBeforeStart: true };
    expect(schema.safeParse(ended).success).toBe(true);
  }
  expect(
    candidacySnapshotSchema.safeParse({ ...completeSnapshot, endedBeforeStart: true }).success,
  ).toBe(false);
});

describe("application output mirrors", () => {
  it("candidacySnapshotSchema parses a complete write result, with null profileVersion allowed", () => {
    expect(candidacySnapshotSchema.parse(completeSnapshot)).toEqual(completeSnapshot);
    expect(
      candidacySnapshotSchema.safeParse({ ...completeSnapshot, profileVersion: null }).success,
    ).toBe(true);
    expect(
      candidacySnapshotSchema.safeParse({ ...completeSnapshot, profileVersion: 0 }).success,
    ).toBe(false);
  });

  it("the seat is a job or the agreed terms: {jobId, agreementId: null} and {jobId: null, agreementId} both parse, at the snapshot, the list entry (jobTitle null) and the detail (threadId)", () => {
    const agreementSeat = {
      ...completeSnapshot,
      jobId: null,
      agreementId: "66666666-6666-4666-8666-666666666666",
    };
    expect(candidacySnapshotSchema.parse(agreementSeat)).toEqual(agreementSeat);
    // The seat columns are nullable, never optional: a snapshot without them
    // is not a snapshot.
    const { agreementId: _omitted, ...withoutAgreement } = completeSnapshot;
    expect(candidacySnapshotSchema.safeParse(withoutAgreement).success).toBe(false);
    const entry = {
      ...agreementSeat,
      endedBeforeStart: false,
      jobTitle: null,
      jobPublished: false,
    };
    expect(candidacyListEntrySchema.parse(entry)).toEqual(entry);
    const detail = {
      ...entry,
      threadId: "77777777-7777-4777-8777-777777777777",
      transitions: [],
      slots: [],
    };
    expect(candidacyDetailSchema.parse(detail)).toEqual(detail);
    // The chat is nullable too (a job seat's pair may have none) and mandatory.
    expect(candidacyDetailSchema.safeParse({ ...detail, threadId: null }).success).toBe(true);
    const { threadId: _dropped, ...withoutThread } = detail;
    expect(candidacyDetailSchema.safeParse(withoutThread).success).toBe(false);
  });

  it("candidacyListEntrySchema joins jobTitle and the closed posting marker to the snapshot", () => {
    const entry = {
      ...completeSnapshot,
      endedBeforeStart: false,
      jobTitle: "Founding Engineer",
      jobPublished: false,
    };
    expect(candidacyListEntrySchema.parse(entry)).toEqual(entry);
    // The join fields are mandatory: a bare snapshot is not a list entry.
    expect(candidacyListEntrySchema.safeParse(completeSnapshot).success).toBe(false);
  });

  it("candidacyDetailSchema carries the timeline as locked transition events (invalid edges rejected)", () => {
    const entry = {
      ...completeSnapshot,
      endedBeforeStart: false,
      jobTitle: "Founding Engineer",
      jobPublished: true,
      threadId: null,
    };
    const detail = {
      ...entry,
      state: "withdrawn",
      transitions: [{ from: "applied", to: "withdrawn", occurredAt: "2026-07-04T10:00:00.000Z" }],
      slots: [],
    };
    expect(candidacyDetailSchema.parse(detail)).toEqual(detail);
    expect(candidacyDetailSchema.safeParse({ ...entry, transitions: [], slots: [] }).success).toBe(
      true,
    );
    expect(
      candidacyDetailSchema.safeParse({
        ...entry,
        transitions: [{ from: "withdrawn", to: "applied", occurredAt: "2026-07-04T10:00:00.000Z" }],
        slots: [],
      }).success,
    ).toBe(false);
  });

  it("candidacyDetailSchema carries interview slots with the candidate's response", () => {
    const entry = {
      ...completeSnapshot,
      endedBeforeStart: false,
      jobTitle: "Founding Engineer",
      jobPublished: true,
      threadId: null,
    };
    const slot = {
      slotId: "00000000-0000-4000-8000-000000000031",
      candidacyId: completeSnapshot.candidacyId,
      status: "proposed",
      startsAt: "2026-08-01T10:00:00.000Z",
      endsAt: null,
      candidateResponse: "declined",
      respondedAt: "2026-07-10T10:00:00.000Z",
      candidateVerdict: null,
      candidateVerdictAt: null,
      employerVerdict: null,
      employerVerdictAt: null,
      contact: null,
      cancelledAt: null,
      cancelledBy: null,
      candidateAvailabilityNote: null,
    };
    const detail = { ...entry, transitions: [], slots: [slot] };
    expect(candidacyDetailSchema.parse(detail)).toEqual(detail);
    // slots is mandatory (the read model always joins it — [] when none).
    expect(candidacyDetailSchema.safeParse({ ...entry, transitions: [] }).success).toBe(false);
    // A response outside the vocabulary is rejected.
    expect(
      candidacyDetailSchema.safeParse({
        ...detail,
        slots: [{ ...slot, candidateResponse: "maybe" }],
      }).success,
    ).toBe(false);
  });

  it("every mirror is strict and rejects unknown keys (additive growth only)", () => {
    for (const schema of [
      candidacySnapshotSchema,
      candidacyListEntrySchema,
      candidacyDetailSchema,
    ]) {
      const objects = collectObjectDefs(schema);
      expect(objects.length).toBeGreaterThanOrEqual(1);
      for (const def of objects) {
        expect(catchallType(def)).toBe("never");
      }
    }
    expect(candidacySnapshotSchema.safeParse({ ...completeSnapshot, unknownKey: 1 }).success).toBe(
      false,
    );
  });

  it("rejects non-ISO datetimes and non-uuid ids", () => {
    expect(
      candidacySnapshotSchema.safeParse({ ...completeSnapshot, appliedAt: "yesterday" }).success,
    ).toBe(false);
    expect(
      candidacySnapshotSchema.safeParse({ ...completeSnapshot, candidacyId: "not-a-uuid" }).success,
    ).toBe(false);
  });
});

describe("employment output mirror", () => {
  const full = { startDate: "2026-08-01", title: "SRE", employmentType: "FULL_TIME" } as const;

  it("employmentSnapshotSchema accepts the seam's employment projection, tenure facts optional", () => {
    expect(employmentSnapshotSchema.parse(full)).toEqual(full);
    // The seam defaults startDate and leaves title/employmentType unset —
    // the minimal write result is just the tenure start.
    expect(employmentSnapshotSchema.parse({ startDate: "2026-08-01" })).toEqual({
      startDate: "2026-08-01",
    });
  });

  it("rejects malformed projections: bad/missing startDate, empty title, non-schema.org type, unknown keys", () => {
    expect(employmentSnapshotSchema.safeParse({ ...full, startDate: "8/1/2026" }).success).toBe(
      false,
    );
    expect(employmentSnapshotSchema.safeParse({ title: "SRE" }).success).toBe(false);
    expect(employmentSnapshotSchema.safeParse({ ...full, title: "" }).success).toBe(false);
    expect(
      employmentSnapshotSchema.safeParse({ ...full, employmentType: "full_time" }).success,
    ).toBe(false);
    // Strict: the mirror grows additively, never via smuggled keys.
    expect(employmentSnapshotSchema.safeParse({ ...full, state: "active" }).success).toBe(false);
    for (const def of collectObjectDefs(employmentSnapshotSchema)) {
      expect(catchallType(def)).toBe("never");
    }
  });
});
