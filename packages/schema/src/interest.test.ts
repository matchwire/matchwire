import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { InterestDirection } from "./candidacy-capture";
import { type InterestKind, MOBILITY_LEVELS } from "./capture";
import {
  candidateCardFields,
  disclosedIntent,
  disclosedIntentFieldsSchema,
  type IntentViewerScope,
  type InterestEvent,
  interestDirectionSchema,
  interestKindDirectionViolation,
  jobInterestEntrySchema,
  mutualSince,
  pairInterestStateSchema,
  personInterestEntrySchema,
  resolveInterestState,
  STRONG_INTEREST_KINDS,
  WEAK_INTEREST_KINDS,
  wasPairEverMutual,
} from "./interest";

/**
 * The pair-interest fold is latest-wins per side; weak verbs
 * never change strong state, kind↔direction constraints, mutual ⇔ the
 * candidate's strong state is `interested` and the employer's is `offered`,
 * and permutation invariance (property test).
 */

const PERSON = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";

/** An event `minutes` into the fold's timeline (distinct id per call). */
function event(
  direction: InterestDirection,
  kind: InterestKind,
  minutes: number,
  overrides: Partial<InterestEvent> = {},
): InterestEvent {
  const at = new Date(Date.UTC(2026, 6, 1, 0, minutes));
  return {
    id: crypto.randomUUID(),
    direction,
    kind,
    personToken: PERSON,
    jobId: JOB,
    occurredAt: at,
    createdAt: at,
    ...overrides,
  };
}

describe("interestDirectionSchema", () => {
  it("accepts exactly the documented value set", () => {
    expect([...interestDirectionSchema.options]).toEqual(["person_to_job", "job_to_person"]);
  });
});

describe("interestKindDirectionViolation", () => {
  it("rejects withdrawn for job_to_person and declined for person_to_job", () => {
    expect(interestKindDirectionViolation("withdrawn", "job_to_person")).not.toBeNull();
    expect(interestKindDirectionViolation("declined", "person_to_job")).not.toBeNull();
  });

  it("accepts withdrawn on person_to_job and declined on job_to_person", () => {
    expect(interestKindDirectionViolation("withdrawn", "person_to_job")).toBeNull();
    expect(interestKindDirectionViolation("declined", "job_to_person")).toBeNull();
  });
});

describe("resolveInterestState", () => {
  it("returns the empty non-mutual state for no events", () => {
    expect(resolveInterestState([])).toEqual({
      personToJob: {},
      jobToPerson: {},
      mutual: false,
    });
  });

  it("latest strong verb wins per side, independently", () => {
    const liked = event("person_to_job", "interested", 0);
    const unliked = event("person_to_job", "not_interested", 10);
    const employer = event("job_to_person", "offered", 5);
    const state = resolveInterestState([liked, unliked, employer]);
    expect(state.personToJob.strong).toMatchObject({ kind: "not_interested", eventId: unliked.id });
    expect(state.jobToPerson.strong).toMatchObject({ kind: "offered", eventId: employer.id });
    expect(state.mutual).toBe(false);
  });

  it("weak verbs (saved/dismissed) never change the strong state", () => {
    const liked = event("person_to_job", "interested", 0);
    const saved = event("person_to_job", "saved", 10);
    const dismissed = event("person_to_job", "dismissed", 20);
    const state = resolveInterestState([liked, saved, dismissed]);
    expect(state.personToJob.strong).toMatchObject({ kind: "interested", eventId: liked.id });
    expect(state.personToJob.weak).toMatchObject({ kind: "dismissed", eventId: dismissed.id });
  });

  it("mutual ⇔ both strong states are interested", () => {
    const candidate = event("person_to_job", "interested", 0);
    const employer = event("job_to_person", "interested", 10);
    expect(resolveInterestState([candidate]).mutual).toBe(false);
    expect(resolveInterestState([candidate, employer]).mutual).toBe(true);
    const declined = event("job_to_person", "declined", 20);
    expect(resolveInterestState([candidate, employer, declined]).mutual).toBe(false);
  });

  it("renewed interest after withdrawal restores mutuality without overwriting history", () => {
    const events = [
      event("person_to_job", "interested", 0),
      event("job_to_person", "interested", 10),
      event("person_to_job", "withdrawn", 20),
      event("person_to_job", "interested", 30),
    ];
    expect(resolveInterestState(events.slice(0, 3)).mutual).toBe(false);
    expect(resolveInterestState(events).mutual).toBe(true);
  });

  it("throws on kind↔direction violations (loud misuse, same convention as the write gate)", () => {
    expect(() => resolveInterestState([event("job_to_person", "withdrawn", 0)])).toThrow(
      RangeError,
    );
    expect(() => resolveInterestState([event("person_to_job", "declined", 0)])).toThrow(RangeError);
  });

  it("the proposal vocabulary: offered is the employer's move, passed the candidate's answer, and the historical job_to_person × interested folds as offered", () => {
    const candidate = event("person_to_job", "interested", 0);
    const legacy = event("job_to_person", "interested", 10);
    const state = resolveInterestState([candidate, legacy]);
    expect(state.jobToPerson.strong).toMatchObject({ kind: "offered", eventId: legacy.id });
    expect(state.mutual).toBe(true);
    // A pass answers the offer without dissolving anything else, and a fresh
    // offer after it reopens the pair; interested after a pass is mutual again.
    const offered = event("job_to_person", "offered", 20);
    const passed = event("person_to_job", "passed", 30);
    expect(resolveInterestState([offered, passed]).mutual).toBe(false);
    expect(resolveInterestState([offered, passed]).personToJob.strong?.kind).toBe("passed");
    expect(
      resolveInterestState([offered, passed, event("person_to_job", "interested", 40)]).mutual,
    ).toBe(true);
    // The WRITE gate refuses the historical spelling and the wrong-direction new kinds.
    const gate = (direction: InterestDirection, kind: InterestKind) =>
      interestKindDirectionViolation(kind, direction) === null;
    expect(gate("job_to_person", "interested")).toBe(false);
    expect(gate("job_to_person", "offered")).toBe(true);
    expect(gate("person_to_job", "offered")).toBe(false);
    expect(gate("person_to_job", "passed")).toBe(true);
    expect(gate("job_to_person", "passed")).toBe(false);
    expect(() => resolveInterestState([event("person_to_job", "offered", 0)])).toThrow(RangeError);
    expect(() => resolveInterestState([event("job_to_person", "passed", 0)])).toThrow(RangeError);
  });

  it("throws when events span more than one person↔job pair", () => {
    const otherJob = event("person_to_job", "interested", 0, {
      jobId: "33333333-3333-4333-8333-333333333333",
    });
    expect(() => resolveInterestState([event("person_to_job", "interested", 0), otherJob])).toThrow(
      RangeError,
    );
  });

  it("ties on occurredAt fall back to createdAt, then id (total order)", () => {
    const at = new Date(Date.UTC(2026, 6, 1));
    const later = new Date(Date.UTC(2026, 6, 2));
    const a = event("person_to_job", "interested", 0, {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      occurredAt: at,
      createdAt: at,
    });
    const b = event("person_to_job", "not_interested", 0, {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      occurredAt: at,
      createdAt: at,
    });
    expect(resolveInterestState([a, b]).personToJob.strong?.eventId).toBe(b.id);
    const earlierIdLaterCreated = event("person_to_job", "interested", 0, {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      occurredAt: at,
      createdAt: later,
    });
    expect(resolveInterestState([earlierIdLaterCreated, b]).personToJob.strong?.eventId).toBe(
      earlierIdLaterCreated.id,
    );
  });

  /**
   * Property (spec acceptance): over sequences of events with DISTINCT
   * timestamps, the fold is permutation-invariant, each side's strong state
   * is the chronologically last strong verb on that side, weak verbs never
   * leak into strong state, and mutual ⇔ the folded strong verbs are the
   * candidate's `interested` and the employer's `offered`.
   */
  it("property: permutation-invariant latest-wins fold over distinct timestamps", () => {
    const kindAndDirection = fc.oneof(
      fc.record({
        direction: fc.constant<InterestDirection>("person_to_job"),
        kind: fc.constantFrom<InterestKind>(
          "interested",
          "passed",
          "saved",
          "not_interested",
          "dismissed",
          "withdrawn",
        ),
      }),
      fc.record({
        direction: fc.constant<InterestDirection>("job_to_person"),
        // `interested` here is the HISTORICAL spelling of the proposal (rows
        // written before `offered` existed), which the fold reads as offered.
        kind: fc.constantFrom<InterestKind>(
          "offered",
          "interested",
          "saved",
          "not_interested",
          "dismissed",
          "declined",
        ),
      }),
    );

    fc.assert(
      fc.property(
        fc.array(kindAndDirection, { maxLength: 24 }).chain((entries) =>
          fc.record({
            events: fc.constant(
              entries.map(({ direction, kind }, index) => event(direction, kind, index)),
            ),
            seed: fc.array(fc.integer(), { minLength: entries.length, maxLength: entries.length }),
          }),
        ),
        ({ events, seed }) => {
          const shuffled = events
            .map((value, index) => ({ value, key: seed[index] ?? 0 }))
            .sort((a, b) => a.key - b.key || a.value.id.localeCompare(b.value.id))
            .map(({ value }) => value);

          const state = resolveInterestState(shuffled);
          expect(state).toEqual(resolveInterestState(events));

          for (const direction of ["person_to_job", "job_to_person"] as const) {
            const side = direction === "person_to_job" ? state.personToJob : state.jobToPerson;
            const strongEvents = events.filter(
              (candidate) =>
                candidate.direction === direction &&
                (STRONG_INTEREST_KINDS as readonly InterestKind[]).includes(candidate.kind),
            );
            const weakEvents = events.filter(
              (candidate) =>
                candidate.direction === direction &&
                (WEAK_INTEREST_KINDS as readonly InterestKind[]).includes(candidate.kind),
            );
            expect(side.strong?.eventId).toBe(strongEvents.at(-1)?.id);
            expect(side.weak?.eventId).toBe(weakEvents.at(-1)?.id);
          }

          const expectMutual =
            state.personToJob.strong?.kind === "interested" &&
            state.jobToPerson.strong?.kind === "offered";
          expect(state.mutual).toBe(expectMutual);
        },
      ),
    );
  });
});

describe("mutualSince", () => {
  const minute = (minutes: number) => new Date(Date.UTC(2026, 6, 1, 0, minutes));

  it("is the later of the two answers, whichever side gave it and in whatever order the events arrive", () => {
    const person = event("person_to_job", "interested", 0);
    const company = event("job_to_person", "offered", 10);
    expect(mutualSince([company, person])).toEqual(minute(10));
    expect(
      mutualSince([event("job_to_person", "offered", 0), event("person_to_job", "interested", 5)]),
    ).toEqual(minute(5));
  });

  it("is not moved by an answer repeated on a mutual pair, and restarts when a dissolved pair completes again", () => {
    const history = [
      event("person_to_job", "interested", 0),
      event("job_to_person", "offered", 10),
      event("person_to_job", "interested", 20),
    ];
    expect(mutualSince(history)).toEqual(minute(10));
    const dissolved = [...history, event("job_to_person", "declined", 30)];
    expect(mutualSince(dissolved)).toBeNull();
    expect(mutualSince([...dissolved, event("job_to_person", "offered", 40)])).toEqual(minute(40));
  });

  it("is null while only one side has answered, and without events", () => {
    expect(mutualSince([])).toBeNull();
    expect(mutualSince([event("person_to_job", "interested", 0)])).toBeNull();
  });
});

/**
 * The ever-mutual prefix fold applies the canonical `resolveInterestState` to every
 * `(occurredAt, createdAt, id)`-ordered prefix, never a re-implementation.
 */
describe("wasPairEverMutual", () => {
  it("returns true while the pair is currently mutual", () => {
    expect(
      wasPairEverMutual([
        event("person_to_job", "interested", 0),
        event("job_to_person", "interested", 10),
      ]),
    ).toBe(true);
  });

  it("returns true for a dissolved mutual match with preserved records", () => {
    expect(
      wasPairEverMutual([
        event("person_to_job", "interested", 0),
        event("job_to_person", "interested", 10),
        event("person_to_job", "withdrawn", 20),
      ]),
    ).toBe(true);
    expect(
      wasPairEverMutual([
        event("person_to_job", "interested", 0),
        event("job_to_person", "interested", 10),
        event("job_to_person", "declined", 20),
      ]),
    ).toBe(true);
  });

  it("returns false for unilateral interest and empty histories", () => {
    expect(wasPairEverMutual([])).toBe(false);
    expect(wasPairEverMutual([event("person_to_job", "interested", 0)])).toBe(false);
    expect(wasPairEverMutual([event("job_to_person", "interested", 0)])).toBe(false);
  });

  it("returns false when both sides were ever interested but never simultaneously", () => {
    // interested → not_interested → the OTHER side's interested: no prefix
    // ever folds mutual, even though both sides said interested once.
    expect(
      wasPairEverMutual([
        event("person_to_job", "interested", 0),
        event("person_to_job", "not_interested", 10),
        event("job_to_person", "interested", 20),
      ]),
    ).toBe(false);
  });

  it("orders prefixes by the shared fold order, not by input array order", () => {
    // Shuffled input of a dissolved mutual — the sort restores chronology.
    expect(
      wasPairEverMutual([
        event("person_to_job", "withdrawn", 20),
        event("job_to_person", "interested", 10),
        event("person_to_job", "interested", 0),
      ]),
    ).toBe(true);
  });

  it("never lets weak verbs form a mutual", () => {
    expect(
      wasPairEverMutual([
        event("person_to_job", "saved", 0),
        event("job_to_person", "interested", 10),
      ]),
    ).toBe(false);
  });
});

/**
 * The MCP-boundary output projections are compile-pinned to the `@matchwire/db`
 * read models at the consumer (`@matchwire/mcp`'s typed conversion functions);
 * these unit tests lock the runtime gate — strict
 * shapes, ISO date strings, the person union, and the openToWork interplay.
 */
describe("MCP output projections", () => {
  const ISO = "2026-07-03T10:00:00.000Z";
  const strongVerb = { kind: "interested", eventId: PERSON, occurredAt: ISO };

  it("pairInterestStateSchema accepts a folded pair with ISO event refs and both sides optional", () => {
    expect(
      pairInterestStateSchema.parse({
        personToJob: { strong: strongVerb },
        jobToPerson: { weak: { kind: "saved", eventId: JOB, occurredAt: ISO } },
        mutual: false,
      }),
    ).toMatchObject({ mutual: false });
    expect(
      pairInterestStateSchema.safeParse({ personToJob: {}, jobToPerson: {}, mutual: false })
        .success,
    ).toBe(true);
  });

  it("pairInterestStateSchema rejects Date-shaped occurredAt, weak kinds in the strong slot, and extra keys", () => {
    expect(
      pairInterestStateSchema.safeParse({
        personToJob: { strong: { ...strongVerb, occurredAt: new Date(ISO) } },
        jobToPerson: {},
        mutual: false,
      }).success,
    ).toBe(false);
    expect(
      pairInterestStateSchema.safeParse({
        personToJob: { strong: { ...strongVerb, kind: "saved" } },
        jobToPerson: {},
        mutual: false,
      }).success,
    ).toBe(false);
    expect(
      pairInterestStateSchema.safeParse({
        personToJob: {},
        jobToPerson: {},
        mutual: true,
        extra: 1,
      }).success,
    ).toBe(false);
  });

  it("personInterestEntrySchema mirrors the own-view entry (negatives allowed on mine, strict otherwise)", () => {
    expect(
      personInterestEntrySchema.parse({
        jobId: JOB,
        jobTitle: null,
        note: null,
        mine: { strong: "withdrawn", weak: "saved" },
        employerInterested: true,
        mutual: false,
      }).mine.strong,
    ).toBe("withdrawn");
    // The counterpart side is a boolean by construction — a kind cannot leak.
    expect(
      personInterestEntrySchema.safeParse({
        jobId: JOB,
        jobTitle: "Founding Engineer",
        note: null,
        mine: {},
        employerInterested: "declined",
        mutual: false,
      }).success,
    ).toBe(false);
  });

  it("jobInterestEntrySchema accepts identified / anonymous / null persons and optional intent", () => {
    const base = {
      personToken: PERSON,
      candidateInterested: true,
      note: null,
      employer: { strong: "declined" },
      mutual: false,
    };
    expect(
      jobInterestEntrySchema.parse({
        ...base,
        person: { kind: "identified", personId: JOB, name: "Hana Smith" },
        intent: { mobility: "actively_looking", sideJobDesire: "open" },
      }).intent?.mobility,
    ).toBe("actively_looking");
    expect(
      jobInterestEntrySchema.safeParse({
        ...base,
        person: {
          kind: "anonymous",
          profile: { schemaVersion: "4.0.0", skills: [{ name: "TypeScript" }] },
        },
      }).success,
    ).toBe(true);
    expect(jobInterestEntrySchema.safeParse({ ...base, person: null }).success).toBe(true);
    // An identified block missing its name is a broken mirror, not data.
    expect(
      jobInterestEntrySchema.safeParse({ ...base, person: { kind: "identified", personId: JOB } })
        .success,
    ).toBe(false);
  });

  it("jobInterestEntrySchema carries the pair's origin as an optional ISO-dated block and rejects a Date or an unknown kind", () => {
    const base = {
      personToken: PERSON,
      person: null,
      candidateInterested: true,
      note: null,
      employer: {},
      mutual: false,
    };
    expect(jobInterestEntrySchema.parse(base).origin).toBeUndefined();
    expect(
      jobInterestEntrySchema.parse({
        ...base,
        // clock-free: fixed fixture never compared with the real clock
        origin: { kind: "expressed_interest", at: "2026-07-01T00:00:00.000Z" },
      }).origin,
    ).toEqual({ kind: "expressed_interest", at: "2026-07-01T00:00:00.000Z" });
    expect(
      jobInterestEntrySchema.safeParse({ ...base, origin: { kind: "matched", at: new Date() } })
        .success,
    ).toBe(false);
    expect(
      jobInterestEntrySchema.safeParse({
        ...base,
        // clock-free: fixed fixture never compared with the real clock
        origin: { kind: "saved", at: "2026-07-01T00:00:00.000Z" },
      }).success,
    ).toBe(false);
  });
});

/**
 * The single ADR-0084 disclosure projection maps a profile with neither axis open
 * (openToWork, and side work under ADR-0165) to undefined and an open one to exactly the
 * mobility/sideJobDesire/availability allowlist with absent fields omitting their keys (property test), the ADR-0117
 * viewer scope narrowing it cross-organization (same-employer auto-blind + org
 * deny list), and the shared card projection gating its `intent` through
 * the same function.
 */
describe("disclosedIntent (the single ADR-0084/0117 projection)", () => {
  const INTRA: IntentViewerScope = { kind: "intra_organization" };
  const fullIntent = {
    mobility: "actively_looking",
    sideJobDesire: "open",
    availability: { earliestStartDate: "2026-10", weeklyHours: 20 },
  } as const;

  it("returns exactly the three allowlist fields while openToWork is on, and the strict schema parses it", () => {
    const disclosed = disclosedIntent({ ...fullIntent, openToWork: true }, INTRA);
    expect(disclosed).toEqual(fullIntent);
    expect(disclosedIntentFieldsSchema.parse(disclosed)).toEqual(fullIntent);
  });

  it("property: the result is undefined or a key-subset of the allowlist — no other profile field ever passes", () => {
    const ALLOWLIST = ["mobility", "sideJobDesire", "availability"] as const;
    const availabilityArb = fc.record(
      {
        earliestStartDate: fc.constant("2026-10"),
        weeklyHours: fc.integer({ min: 1, max: 40 }),
      },
      { requiredKeys: [] },
    );
    // A structurally wider profile than the Pick the function reads: the
    // extra fields (basics/skills/desiredLocations) must NEVER pass through.
    const profileArb = fc.record(
      {
        openToWork: fc.boolean(),
        mobility: fc.constantFrom(...MOBILITY_LEVELS),
        sideJobDesire: fc.constantFrom("not_open" as const, "open" as const),
        availability: availabilityArb,
        basics: fc.constant({ name: "Hana Smith" }),
        skills: fc.constant([{ name: "TypeScript" }]),
        desiredLocations: fc.constant(["JP-13"]),
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(profileArb, (profile) => {
        const disclosed = disclosedIntent(profile, INTRA);
        if (profile.openToWork !== true) {
          expect(disclosed).toBeUndefined();
          return;
        }
        expect(disclosed).toBeDefined();
        for (const key of Object.keys(disclosed ?? {})) {
          expect(ALLOWLIST).toContain(key);
        }
        for (const key of ALLOWLIST) {
          // Present ⇔ the profile declares it — an absent field omits its key.
          expect(disclosed !== undefined && key in disclosed).toBe(profile[key] !== undefined);
          expect(disclosed?.[key]).toEqual(profile[key]);
        }
      }),
    );
  });

  // --- The ADR-0117 cross-organization narrowing --------------------------------

  /** Arbitrary profile wide enough to exercise every gate branch. */
  const scopedProfileArb = fc.record(
    {
      openToWork: fc.boolean(),
      mobility: fc.constantFrom(...MOBILITY_LEVELS),
      sideJobDesire: fc.constantFrom("not_open" as const, "open" as const),
      availability: fc.record(
        { earliestStartDate: fc.constant("2026-10"), weeklyHours: fc.integer({ min: 1, max: 40 }) },
        { requiredKeys: [] },
      ),
    },
    { requiredKeys: [] },
  );
  const orgIdArb = fc.uuid();
  const orgIdsArb = fc.uniqueArray(orgIdArb, { maxLength: 4 });

  it("cross_organization returns undefined for every profile when employerOrgIds contains the viewer", () => {
    fc.assert(
      fc.property(
        scopedProfileArb,
        orgIdArb,
        orgIdsArb,
        orgIdsArb,
        (profile, viewer, employers, denied) => {
          const scope: IntentViewerScope = {
            kind: "cross_organization",
            viewerOrgId: viewer,
            employerOrgIds: [...employers, viewer],
            deniedOrgIds: denied,
          };
          expect(disclosedIntent({ ...profile, openToWork: true }, scope)).toBeUndefined();
          expect(disclosedIntent(profile, scope)).toBeUndefined();
        },
      ),
    );
  });

  it("cross_organization returns undefined for every profile when deniedOrgIds contains the viewer", () => {
    fc.assert(
      fc.property(
        scopedProfileArb,
        orgIdArb,
        orgIdsArb,
        orgIdsArb,
        (profile, viewer, employers, denied) => {
          const scope: IntentViewerScope = {
            kind: "cross_organization",
            viewerOrgId: viewer,
            employerOrgIds: employers.filter((org) => org !== viewer),
            deniedOrgIds: [...denied, viewer],
          };
          expect(disclosedIntent({ ...profile, openToWork: true }, scope)).toBeUndefined();
          expect(disclosedIntent(profile, scope)).toBeUndefined();
        },
      ),
    );
  });

  it("property: cross_organization with the viewer in NEITHER set equals the audience-proven intra output — empty sets included", () => {
    fc.assert(
      fc.property(
        scopedProfileArb,
        orgIdArb,
        orgIdsArb,
        orgIdsArb,
        (profile, viewer, employers, denied) => {
          const scope: IntentViewerScope = {
            kind: "cross_organization",
            viewerOrgId: viewer,
            employerOrgIds: employers.filter((org) => org !== viewer),
            deniedOrgIds: denied.filter((org) => org !== viewer),
          };
          // The cross-org arm's employer blind is structural, so a
          // non-blinded viewer holds the same proof an intra caller passes
          // via sideJobAudience (ADR-0165) — the outputs must agree.
          expect(disclosedIntent(profile, scope)).toEqual(
            disclosedIntent(profile, {
              kind: "intra_organization",
              sideJobAudience: { viewerOrgId: viewer, employerOrgIds: [] },
            }),
          );
        },
      ),
    );
  });

  describe("the side-job arm (ADR-0165)", () => {
    const VIEWER = "11111111-1111-4111-8111-111111111111";
    const OTHER = "22222222-2222-4222-8222-222222222222";
    const sideJobOnly = {
      mobility: "not_looking",
      sideJobDesire: "open",
      availability: { weeklyHours: 10 },
    } as const;
    const provenScope: IntentViewerScope = {
      kind: "intra_organization",
      sideJobAudience: { viewerOrgId: VIEWER, employerOrgIds: [OTHER] },
    };

    it("fail-closed: an intra caller without sideJobAudience keeps the arm shut", () => {
      expect(disclosedIntent(sideJobOnly, INTRA)).toBeUndefined();
    });

    it("proven non-employer audience opens the arm: the full allowlist discloses", () => {
      expect(disclosedIntent(sideJobOnly, provenScope)).toEqual(sideJobOnly);
      expect(disclosedIntentFieldsSchema.parse(disclosedIntent(sideJobOnly, provenScope))).toEqual(
        sideJobOnly,
      );
    });

    it("the viewer among the person's employer orgs keeps the arm shut (own-employer blind)", () => {
      const scope: IntentViewerScope = {
        kind: "intra_organization",
        sideJobAudience: { viewerOrgId: VIEWER, employerOrgIds: [OTHER, VIEWER] },
      };
      expect(disclosedIntent(sideJobOnly, scope)).toBeUndefined();
    });

    it("not_open and unset desire never open the arm, audience proof or not", () => {
      expect(
        disclosedIntent({ ...sideJobOnly, sideJobDesire: "not_open" }, provenScope),
      ).toBeUndefined();
      const { sideJobDesire: _absent, ...noDesire } = sideJobOnly;
      expect(disclosedIntent(noDesire, provenScope)).toBeUndefined();
    });

    it("openToWork keeps ADR-0117 §5's posture bit-for-bit: it discloses without audience facts, employer-viewer included", () => {
      const openProfile = { ...sideJobOnly, mobility: "open_to_move", openToWork: true } as const;
      const employerViewer: IntentViewerScope = {
        kind: "intra_organization",
        sideJobAudience: { viewerOrgId: VIEWER, employerOrgIds: [VIEWER] },
      };
      for (const scope of [INTRA, provenScope, employerViewer]) {
        expect(disclosedIntent(openProfile, scope)).toEqual({
          mobility: "open_to_move",
          sideJobDesire: "open",
          availability: { weeklyHours: 10 },
        });
      }
    });

    it("cross_organization: the side-job arm opens for a non-blinded viewer and stays shut for employers and denied orgs", () => {
      const open: IntentViewerScope = {
        kind: "cross_organization",
        viewerOrgId: VIEWER,
        employerOrgIds: [OTHER],
        deniedOrgIds: [],
      };
      expect(disclosedIntent(sideJobOnly, open)).toEqual(sideJobOnly);
      expect(disclosedIntent(sideJobOnly, { ...open, employerOrgIds: [VIEWER] })).toBeUndefined();
      expect(disclosedIntent(sideJobOnly, { ...open, deniedOrgIds: [VIEWER] })).toBeUndefined();
    });
  });
});

describe("candidateCardFields (the shared card projection)", () => {
  const declared = {
    skills: [
      { name: "TypeScript", provenance: "provided" as const },
      { name: "PostgreSQL", provenance: "provided" as const },
    ],
    desiredLocations: ["JP-13"],
    desiredSalaries: [{ currency: "JPY", min: 7_000_000, unit: "YEAR" as const }],
  };

  it("projects verbatim skill names + declared desired fields, intent via the disclosure gate", () => {
    const card = candidateCardFields(
      { ...declared, openToWork: true, mobility: "actively_looking" },
      { kind: "intra_organization" },
    );
    expect(card).toEqual({
      skills: ["TypeScript", "PostgreSQL"],
      desiredLocations: declared.desiredLocations,
      desiredSalaries: declared.desiredSalaries,
      intent: { mobility: "actively_looking" },
    });
  });

  it("has NO intent key while openToWork is off, and defaults skills to []", () => {
    const card = candidateCardFields(
      { openToWork: false, mobility: "actively_looking" },
      { kind: "intra_organization" },
    );
    expect(card).toEqual({ skills: [] });
    expect("intent" in card).toBe(false);
    expect("desiredLocations" in card).toBe(false);
    expect("desiredSalaries" in card).toBe(false);
  });

  it("omits desiredSalaries for an empty preference list", () => {
    const card = candidateCardFields({ desiredSalaries: [] }, { kind: "intra_organization" });
    expect("desiredSalaries" in card).toBe(false);
  });

  it("drops ONLY the intent key under a blinding cross-organization scope — the desired conditions are not intent (ADR-0117)", () => {
    const viewer = "11111111-1111-4111-8111-111111111111";
    const card = candidateCardFields(
      { ...declared, openToWork: true, mobility: "actively_looking" },
      {
        kind: "cross_organization",
        viewerOrgId: viewer,
        employerOrgIds: [viewer],
        deniedOrgIds: [],
      },
    );
    expect(card).toEqual({
      skills: ["TypeScript", "PostgreSQL"],
      desiredLocations: declared.desiredLocations,
      desiredSalaries: declared.desiredSalaries,
    });
    expect("intent" in card).toBe(false);
  });
});
