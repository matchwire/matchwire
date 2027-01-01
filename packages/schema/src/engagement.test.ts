import { describe, expect, it } from "vitest";
import { ACTIVE_CANDIDACY_STATES } from "./candidacy";
import {
  type ActiveCandidacyState,
  deriveEngagementStage,
  deriveNextActor,
  type EngagementFacts,
  type EngagementNextActor,
  type EngagementStage,
  endedEngagementSchema,
  engagementSchema,
  engagementTimelineEntrySchema,
  engagementTimelineSchema,
} from "./engagement";

/** Facts builder — defaults to the quiet baseline (no slots, no proposal). */
function facts(overrides: Partial<EngagementFacts> = {}): EngagementFacts {
  return {
    candidacyState: null,
    hasFutureConfirmedSlot: false,
    hasPastConfirmedSlot: false,
    hasOpenProposal: false,
    hasPendingResultInput: false,
    hasCancelledInterview: false,
    ...overrides,
  };
}

describe("deriveEngagementStage mapping", () => {
  // Every mapping row: [row, facts, expected]
  const table: [string, EngagementFacts, EngagementStage][] = [
    [
      "#1 confirmed future slot → meeting",
      facts({ candidacyState: "interviewing", hasFutureConfirmedSlot: true }),
      "meeting",
    ],
    ["#2 offered (no slot rows) → awaiting", facts({ candidacyState: "offered" }), "awaiting"],
    ["#2 accepted (no slot rows) → awaiting", facts({ candidacyState: "accepted" }), "awaiting"],
    [
      "#3 cancelled interview standing (applied) → scheduling (D-139)",
      facts({ candidacyState: "applied", hasCancelledInterview: true }),
      "scheduling",
    ],
    [
      "#4 confirmed slots all past → awaiting",
      facts({ candidacyState: "interviewing", hasPastConfirmedSlot: true }),
      "awaiting",
    ],
    [
      "#5 open proposal → scheduling",
      facts({ candidacyState: "applied", hasOpenProposal: true }),
      "scheduling",
    ],
    [
      "#5 screening_passed → scheduling",
      facts({ candidacyState: "screening_passed" }),
      "scheduling",
    ],
    ["#5 interviewing → scheduling", facts({ candidacyState: "interviewing" }), "scheduling"],
    ["#5 scout-only (mutual, no candidacy) → scheduling", facts(), "scheduling"],
    ["#6 applied with no slots → screening", facts({ candidacyState: "applied" }), "screening"],
  ];
  it.each(table)("%s", (_row, input, expected) => {
    expect(deriveEngagementStage(input)).toBe(expected);
  });

  // Boundary cases prove that the first matching row wins.
  it("a future confirmed meeting outranks an open proposal (row 1 over row 5)", () => {
    expect(
      deriveEngagementStage(
        facts({
          candidacyState: "interviewing",
          hasFutureConfirmedSlot: true,
          hasOpenProposal: true,
        }),
      ),
    ).toBe("meeting");
  });

  it("a past confirmation plus an offer yields awaiting through row 2 before row 4", () => {
    expect(
      deriveEngagementStage(facts({ candidacyState: "offered", hasPastConfirmedSlot: true })),
    ).toBe("awaiting");
  });

  it("a canceled interview outranks past confirmations for scheduling but yields to an offer or future meeting", () => {
    // A decided first interview followed by a cancelled second one: no
    // confirmed slot awaits the employer's verdict, so "awaiting results"
    // would be a lie — the schedule's wait wins.
    expect(
      deriveEngagementStage(
        facts({
          candidacyState: "interviewing",
          hasPastConfirmedSlot: true,
          hasCancelledInterview: true,
        }),
      ),
    ).toBe("scheduling");
    expect(
      deriveEngagementStage(facts({ candidacyState: "offered", hasCancelledInterview: true })),
    ).toBe("awaiting");
    expect(
      deriveEngagementStage(facts({ candidacyState: "accepted", hasCancelledInterview: true })),
    ).toBe("awaiting");
    expect(
      deriveEngagementStage(
        facts({
          candidacyState: "applied",
          hasFutureConfirmedSlot: true,
          hasCancelledInterview: true,
        }),
      ),
    ).toBe("meeting");
    // Either side's cancellation reads the same: the fact carries no side.
    expect(
      deriveEngagementStage(
        facts({ candidacyState: "screening_passed", hasCancelledInterview: true }),
      ),
    ).toBe("scheduling");
  });

  it("the cancelled-interview fact off, every pre-existing input keeps its answer (rows 2 and 4 answer alike, so their swap changes nothing)", () => {
    const states: (ActiveCandidacyState | null)[] = [null, ...ACTIVE_CANDIDACY_STATES];
    const bools = [false, true];
    for (const candidacyState of states) {
      for (const hasFutureConfirmedSlot of bools) {
        for (const hasPastConfirmedSlot of bools) {
          for (const hasOpenProposal of bools) {
            const input = facts({
              candidacyState,
              hasFutureConfirmedSlot,
              hasPastConfirmedSlot,
              hasOpenProposal,
            });
            // Compare with the original five cases independently of the new inputs.
            const legacy: EngagementStage = hasFutureConfirmedSlot
              ? "meeting"
              : hasPastConfirmedSlot
                ? "awaiting"
                : candidacyState === "offered" || candidacyState === "accepted"
                  ? "awaiting"
                  : hasOpenProposal ||
                      candidacyState === "screening_passed" ||
                      candidacyState === "interviewing" ||
                      candidacyState === null
                    ? "scheduling"
                    : "screening";
            expect(deriveEngagementStage(input), JSON.stringify(input)).toBe(legacy);
          }
        }
      }
    }
  });
});

describe("deriveNextActor decision table", () => {
  // Every next-actor mapping row: [row, facts, expected]
  const table: [string, EngagementFacts, EngagementNextActor][] = [
    [
      "open proposal awaits your response → you",
      facts({ candidacyState: "interviewing", hasOpenProposal: true }),
      "you",
    ],
    ["offered and awaiting your acceptance → you", facts({ candidacyState: "offered" }), "you"],
    [
      "future confirmed meeting → you",
      facts({ candidacyState: "interviewing", hasFutureConfirmedSlot: true }),
      "you",
    ],
    [
      "awaiting your own result → you",
      facts({
        candidacyState: "interviewing",
        hasPastConfirmedSlot: true,
        hasPendingResultInput: true,
      }),
      "you",
    ],
    [
      "your result is in and the other party is pending → their_agent",
      facts({ candidacyState: "interviewing", hasPastConfirmedSlot: true }),
      "their_agent",
    ],
    ["awaiting (accepted) → their_agent", facts({ candidacyState: "accepted" }), "their_agent"],
    ["screening (applied) → their_agent", facts({ candidacyState: "applied" }), "their_agent"],
    [
      "scheduling without an open proposal, waiting for slots → their_agent",
      facts({ candidacyState: "screening_passed" }),
      "their_agent",
    ],
    ["scheduling, scout-only → their_agent", facts(), "their_agent"],
    [
      "scheduling after cancellation, employer proposes new slots → their_agent",
      facts({ candidacyState: "applied", hasCancelledInterview: true }),
      "their_agent",
    ],
    [
      "cancelled interview + past confirmed slot with the input open → their_agent (the stage is scheduling, so the awaiting row never fires)",
      facts({
        candidacyState: "interviewing",
        hasPastConfirmedSlot: true,
        hasPendingResultInput: true,
        hasCancelledInterview: true,
      }),
      "their_agent",
    ],
    [
      "cancelled interview + offered → you (the acceptance is still the next move)",
      facts({ candidacyState: "offered", hasCancelledInterview: true }),
      "you",
    ],
  ];
  it.each(table)("%s", (_row, input, expected) => {
    expect(deriveNextActor(input)).toBe(expected);
  });

  // Exhaust the current input space to lock the invariant that no row returns `your_agent`.
  it("never returns your_agent for any current input", () => {
    const states: (ActiveCandidacyState | null)[] = [null, ...ACTIVE_CANDIDACY_STATES];
    const bools = [false, true];
    for (const candidacyState of states) {
      for (const hasFutureConfirmedSlot of bools) {
        for (const hasPastConfirmedSlot of bools) {
          for (const hasOpenProposal of bools) {
            for (const hasPendingResultInput of bools) {
              for (const hasCancelledInterview of bools) {
                expect(
                  deriveNextActor({
                    candidacyState,
                    hasFutureConfirmedSlot,
                    hasPastConfirmedSlot,
                    hasOpenProposal,
                    hasPendingResultInput,
                    hasCancelledInterview,
                  }),
                ).not.toBe("your_agent");
              }
            }
          }
        }
      }
    }
  });

  it("the missing input flag affects only awaiting and preserves proposal and meeting precedence", () => {
    // The pending flag never hijacks an earlier row: proposal and meeting win first.
    expect(
      deriveNextActor(
        facts({
          candidacyState: "interviewing",
          hasOpenProposal: true,
          hasPendingResultInput: true,
        }),
      ),
    ).toBe("you");
    expect(
      deriveNextActor(
        facts({
          candidacyState: "interviewing",
          hasFutureConfirmedSlot: true,
          hasPendingResultInput: true,
        }),
      ),
    ).toBe("you");
    // Screening never turns on the flag's row (stage gate).
    expect(deriveNextActor(facts({ candidacyState: "applied", hasPendingResultInput: true }))).toBe(
      "their_agent",
    );
  });
});

describe("engagement schemas", () => {
  const base = {
    jobId: "11111111-1111-4111-8111-111111111111",
    agreementId: null,
    companyName: "Acme Ltd.",
    jobTitle: "Founding Engineer",
    via: "conversation",
    candidacyState: null,
    stage: "scheduling",
    nextActor: "their_agent",
    latestEventAt: new Date("2026-06-01T09:00:00Z"),
    threadId: "22222222-2222-4222-8222-222222222222",
    hasPendingResultInput: false,
    hasCancelledInterview: false,
  };

  it("requires the cancelled-interview fact on every ledger row and refuses a row without it", () => {
    const { hasCancelledInterview: _dropped, ...without } = base;
    expect(engagementSchema.safeParse(without).success).toBe(false);
    expect(engagementSchema.parse({ ...base, hasCancelledInterview: true })).toMatchObject({
      hasCancelledInterview: true,
    });
  });

  it("parses a scout-only ledger row", () => {
    expect(engagementSchema.parse(base)).toMatchObject({
      via: "conversation",
      stage: "scheduling",
    });
  });

  it("distinguishes an offer from its acceptance within the same stage", () => {
    for (const candidacyState of ["offered", "accepted"]) {
      const row = { ...base, stage: "awaiting", candidacyState };
      expect(engagementSchema.parse(row)).toEqual(row);
    }
    expect(engagementSchema.safeParse({ ...base, candidacyState: "declined" }).success).toBe(false);
  });

  it("rejects an unknown stage (closed vocabulary)", () => {
    expect(() => engagementSchema.parse({ ...base, stage: "offered" })).toThrow();
  });

  it("parses an interest-pair ledger row without a thread or candidacy", () => {
    expect(engagementSchema.parse({ ...base, via: "interest", threadId: null })).toMatchObject({
      via: "interest",
      threadId: null,
    });
    expect(() => engagementSchema.parse({ ...base, via: "footprint" })).toThrow();
  });

  it("names exactly one seat: the agreed-terms row carries agreementId with jobId null, and neither/both refuse (ADR-0229)", () => {
    const agreementId = "44444444-4444-4444-8444-444444444444";
    const onTerms = {
      ...base,
      jobId: null,
      agreementId,
      jobTitle: null,
    };
    expect(engagementSchema.parse(onTerms)).toMatchObject({ jobId: null, agreementId });
    expect(engagementSchema.safeParse({ ...base, jobId: null }).success).toBe(false);
    expect(engagementSchema.safeParse({ ...base, agreementId }).success).toBe(false);
    const ended = {
      jobId: base.jobId,
      agreementId: null,
      threadId: null,
      companyName: base.companyName,
      jobTitle: base.jobTitle,
      endState: "withdrawn",
      endedAt: new Date("2026-06-02T09:00:00Z"),
    };
    expect(endedEngagementSchema.parse(ended)).toMatchObject({ jobId: base.jobId, threadId: null });
    expect(
      endedEngagementSchema.parse({
        ...ended,
        jobId: null,
        agreementId,
        threadId: base.threadId,
        jobTitle: null,
      }),
    ).toMatchObject({ jobId: null, agreementId, threadId: base.threadId });
    expect(endedEngagementSchema.safeParse({ ...ended, jobId: null }).success).toBe(false);
    expect(endedEngagementSchema.safeParse({ ...ended, agreementId }).success).toBe(false);
  });

  it("parses a timeline with all four entry sources and an ended header", () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 5, 1, 9, minute));
    const timeline = engagementTimelineSchema.parse({
      jobId: base.jobId,
      companyName: base.companyName,
      // Job fields are grouped into the shared job-facts fragment.
      job: {
        title: "Founding Engineer",
        summary: "Build the marketplace.",
        published: true,
      },
      via: "apply",
      ended: true,
      shareEndsAt: null,
      stage: null,
      nextActor: null,
      threadId: null,
      candidacyId: "33333333-3333-4333-8333-333333333333",
      candidacyState: "withdrawn",
      appliedAt: at(0),
      confirmedSlot: {
        id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
        startsAt: at(30),
        endsAt: null,
        candidateVerdict: "continue",
        candidateVerdictAt: at(31),
        employerVerdict: null,
        employerVerdictAt: null,
        employerContact: null,
      },
      cancelledInterview: null,
      entries: [
        {
          source: "interest",
          id: "a",
          occurredAt: at(0),
          actor: "you",
          kind: "interested",
          direction: "person_to_job",
        },
        {
          source: "message",
          id: "b",
          occurredAt: at(1),
          actor: "their_agent",
          snippet: "Hello",
        },
        {
          source: "slot",
          id: "c:proposed",
          occurredAt: at(2),
          actor: "their_agent",
          event: "proposed",
          startsAt: at(30),
          endsAt: null,
          response: null,
          cancelledBy: null,
          availabilityNote: null,
        },
        {
          source: "transition",
          id: "e",
          occurredAt: at(4),
          actor: "you",
          toState: "withdrawn",
        },
      ],
    });
    expect(timeline.entries).toHaveLength(4);
    expect(new Set(timeline.entries.map((entry) => entry.source))).toEqual(
      new Set(["interest", "message", "slot", "transition"]),
    );
    expect(timeline.shareEndsAt).toBeNull();
    const { shareEndsAt: _dropped, ...withoutShareEndsAt } = timelineBase;
    expect(engagementTimelineSchema.safeParse(withoutShareEndsAt).success).toBe(false);
  });

  // A parseable timeline header — the strictObject baseline every rejection
  // test perturbs ONE entry against (the spread-of-`base` shape carried
  // list-row-only keys that strictObject rejects on its own).
  const timelineBase = {
    jobId: base.jobId,
    companyName: base.companyName,
    job: null,
    via: "conversation",
    ended: false,
    shareEndsAt: null,
    stage: "scheduling",
    nextActor: "their_agent",
    threadId: base.threadId,
    candidacyId: null,
    candidacyState: null,
    appliedAt: null,
    confirmedSlot: null,
    cancelledInterview: null,
    entries: [],
  };

  it("parses a timeline with a null job (the row-gone fallback) and rejects the retired flat fields", () => {
    expect(engagementTimelineSchema.parse(timelineBase).job).toBeNull();
    // The former flat job fields are rejected to prevent a second definition.
    expect(() =>
      engagementTimelineSchema.parse({ ...timelineBase, jobTitle: "Founding Engineer" }),
    ).toThrow();
  });

  it("carries the pair's cancellation row (who, and the candidate's words) and the rail's cancelled interview; the strict shapes refuse a side-less row (D-139)", () => {
    const cancelledEntry = {
      source: "slot",
      id: "c:cancelled",
      occurredAt: new Date("2026-07-05T00:00:00Z"),
      actor: "their_agent",
      event: "cancelled",
      startsAt: new Date("2026-07-10T01:00:00Z"),
      endsAt: null,
      response: null,
      cancelledBy: "employer",
      availabilityNote: "Weekday evenings",
    } as const;
    expect(engagementTimelineEntrySchema.parse(cancelledEntry)).toEqual(cancelledEntry);
    expect(
      engagementTimelineEntrySchema.safeParse({ ...cancelledEntry, cancelledBy: "staff" }).success,
    ).toBe(false);
    const { cancelledBy: _dropped, ...sideless } = cancelledEntry;
    expect(engagementTimelineEntrySchema.safeParse(sideless).success).toBe(false);
    const cancelledInterview = {
      startsAt: new Date("2026-07-10T01:00:00Z"),
      endsAt: null,
      cancelledBy: "candidate",
      availabilityNote: null,
      availabilityRegistered: false,
    } as const;
    expect(
      engagementTimelineSchema.parse({ ...timelineBase, cancelledInterview }).cancelledInterview,
    ).toEqual(cancelledInterview);
    expect(
      engagementTimelineSchema.safeParse({
        ...timelineBase,
        cancelledInterview: { ...cancelledInterview, cancelledBy: null },
      }).success,
    ).toBe(false);
  });

  it("carries the confirmed slot's id and rejects an id-less slot (the ICS link's key)", () => {
    const slot = {
      id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      startsAt: new Date("2026-08-01T10:00:00Z"),
      endsAt: null,
      candidateVerdict: null,
      candidateVerdictAt: null,
      employerVerdict: null,
      employerVerdictAt: null,
      employerContact: null,
    };
    expect(
      engagementTimelineSchema.parse({ ...timelineBase, confirmedSlot: slot }).confirmedSlot?.id,
    ).toBe(slot.id);
    const { id: _dropped, ...withoutId } = slot;
    expect(() =>
      engagementTimelineSchema.parse({ ...timelineBase, confirmedSlot: withoutId }),
    ).toThrow();
  });

  it("rejects a weak-verb interest entry (ADR-0084: weak verbs never surface)", () => {
    expect(() =>
      engagementTimelineSchema.parse({
        ...timelineBase,
        entries: [
          {
            source: "interest",
            id: "a",
            occurredAt: new Date(),
            actor: "you",
            kind: "saved",
            direction: "person_to_job",
          },
        ],
      }),
    ).toThrow();
  });

  it("rejects an unknown source on an otherwise valid timeline entry", () => {
    const entry = {
      source: "message",
      id: "m",
      occurredAt: new Date(),
      actor: "you",
      snippet: "Hello",
    };
    const schema = engagementTimelineSchema.shape.entries.element;
    expect(schema.parse(entry)).toEqual(entry);
    expect(() => schema.parse({ ...entry, source: "unknown" })).toThrow();
  });

  describe("confirmedSlot.employerContact — the posting's contact mirrored beside the schedule (ADR-0216)", () => {
    const slot = {
      id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      startsAt: new Date("2026-08-01T10:00:00Z"),
      endsAt: null,
      candidateVerdict: null,
      candidateVerdictAt: null,
      employerVerdict: null,
      employerVerdictAt: null,
    };

    it("carries a stated contact verbatim and null for none; the seat is required (strict), and a note-only value is refused", () => {
      const contact = {
        phone: "03-1234-5678",
        email: "hr@example.com",
        note: "Direct recruiting contact",
      };
      expect(
        engagementTimelineSchema.parse({
          ...timelineBase,
          confirmedSlot: { ...slot, employerContact: contact },
        }).confirmedSlot?.employerContact,
      ).toEqual(contact);
      expect(
        engagementTimelineSchema.parse({
          ...timelineBase,
          confirmedSlot: { ...slot, employerContact: null },
        }).confirmedSlot?.employerContact,
      ).toBeNull();
      expect(
        engagementTimelineSchema.safeParse({ ...timelineBase, confirmedSlot: slot }).success,
      ).toBe(false);
      expect(
        engagementTimelineSchema.safeParse({
          ...timelineBase,
          confirmedSlot: { ...slot, employerContact: { note: "Recruiter" } },
        }).success,
      ).toBe(false);
    });

    it("pins the confirmedSlot key set by identity — a per-interview override changes what resolves into employerContact, never the face (ADR-0217)", () => {
      expect(Object.keys(engagementTimelineSchema.shape.confirmedSlot.unwrap().shape)).toEqual([
        "id",
        "startsAt",
        "endsAt",
        "candidateVerdict",
        "candidateVerdictAt",
        "employerVerdict",
        "employerVerdictAt",
        "employerContact",
      ]);
    });
  });
});
