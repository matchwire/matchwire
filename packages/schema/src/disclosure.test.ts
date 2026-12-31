import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type CandidateProfile, candidateProfileSchema } from "./candidate";
import * as schemaIndex from "./index";
import {
  anonymousCandidateProfileSchema,
  anonymousHandleOf,
  canDisclose,
  type ConsentEvent,
  consentEventKindSchema,
  type ConsentState,
  grantConsentInputSchema,
  INTENT_FIELD_KEYS,
  PERSON_RECORD_OWNER,
  projectCandidateProfile,
  projectSnippet,
  resolveCandidateIdentity,
  resolveConsentState,
  SHARED_PHONE_MAX_LENGTH,
  sharedContactsSchema,
  stripIntentFields,
  VISIBILITY_LEVEL_ORDER,
  visibilityAtLeast,
  type VisibilityLevel,
  visibilityLevelSchema,
  withdrawConsentInputSchema,
} from "./disclosure";
import { EMAIL_MAX_LENGTH } from "./string-limits";
import { catchallType, collectObjectDefs } from "./test-helpers";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/**
 * Disclosure and consent gates are exercised independently at each boundary.
 */

const PERSON = "11111111-1111-4111-8111-111111111111";
const OWNER_ORGANIZATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GRANTEE_A = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const GRANTEE_B = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

let eventCounter = 0;

/** A consent event with deterministic timestamps unless overridden. */
function event(overrides: Partial<ConsentEvent> & Pick<ConsentEvent, "kind">): ConsentEvent {
  eventCounter += 1;
  const at = new Date(Date.UTC(2026, 0, 1) + eventCounter * 60_000);
  return {
    id: crypto.randomUUID(),
    personToken: PERSON,
    granteeOrganizationId: GRANTEE_A,
    occurredAt: at,
    createdAt: at,
    ...(overrides.kind === "granted" ? { level: "anonymous" as const } : {}),
    ...overrides,
  };
}

const documentedSets = [
  {
    name: "visibilityLevelSchema",
    schema: visibilityLevelSchema,
    values: ["none", "anonymous", "full"],
  },
  {
    name: "consentEventKindSchema",
    schema: consentEventKindSchema,
    values: ["granted", "withdrawn"],
  },
] as const;

describe("disclosure enum gates", () => {
  it.each(documentedSets)("$name accepts exactly the documented set", ({ schema, values }) => {
    expect([...schema.options]).toEqual(values);
    for (const value of values) {
      expect(schema.safeParse(value).success).toBe(true);
    }
    for (const bad of ["", "public", "FULL", "opt_out", "revoked", "42"]) {
      expect(schema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("visibilityAtLeast", () => {
  it("matches the declared order over the exhaustive 3x3 truth table", () => {
    for (const level of VISIBILITY_LEVEL_ORDER) {
      for (const floor of VISIBILITY_LEVEL_ORDER) {
        expect(visibilityAtLeast(level, floor), `${level} >= ${floor}`).toBe(
          VISIBILITY_LEVEL_ORDER.indexOf(level) >= VISIBILITY_LEVEL_ORDER.indexOf(floor),
        );
      }
    }
  });

  it("declares exactly none < anonymous < full", () => {
    expect([...VISIBILITY_LEVEL_ORDER]).toEqual(["none", "anonymous", "full"]);
  });
});

describe("resolveConsentState", () => {
  it("a grant is active at its level", () => {
    const granted = event({ kind: "granted", level: "anonymous" });
    const state = resolveConsentState([granted]);
    expect(state.get(GRANTEE_A)).toEqual({
      level: "anonymous",
      consentRef: granted.id,
    });
  });

  it("grant then withdraw is inactive", () => {
    const state = resolveConsentState([
      event({ kind: "granted", level: "full" }),
      event({ kind: "withdrawn" }),
    ]);
    expect(state.get(GRANTEE_A)).toBeUndefined();
  });

  it("withdraw then later re-grant is active at the new level", () => {
    const first = event({ kind: "granted", level: "anonymous" });
    const withdrawal = event({ kind: "withdrawn" });
    const regrant = event({ kind: "granted", level: "full" });
    const state = resolveConsentState([first, withdrawal, regrant]);
    expect(state.get(GRANTEE_A)).toEqual({
      level: "full",
      consentRef: regrant.id,
    });
  });

  it("grants to two grantee organizations are independent", () => {
    const state = resolveConsentState([
      event({ kind: "granted", level: "full", granteeOrganizationId: GRANTEE_A }),
      event({ kind: "granted", level: "anonymous", granteeOrganizationId: GRANTEE_B }),
      event({ kind: "withdrawn", granteeOrganizationId: GRANTEE_A }),
    ]);
    expect(state.get(GRANTEE_A)).toBeUndefined();
    expect(state.get(GRANTEE_B)?.level).toBe("anonymous");
  });

  it("throws when events span more than one person (misuse is loud)", () => {
    expect(() =>
      resolveConsentState([
        event({ kind: "granted", level: "full" }),
        event({ kind: "granted", level: "full", personToken: crypto.randomUUID() }),
      ]),
    ).toThrow(RangeError);
  });
});

function dateAtStep(step: number) {
  return new Date(Date.UTC(2026, 0, 1) + step * 60_000);
}

/** Small date pool so occurredAt/createdAt ties actually occur. */
const dateArb = fc.integer({ min: 0, max: 3 }).map((step) => dateAtStep(step));

const consentEventArb: fc.Arbitrary<ConsentEvent> = fc
  .record({
    id: fc.uuid(),
    granteeOrganizationId: fc.constantFrom(GRANTEE_A, GRANTEE_B),
    kind: fc.constantFrom("granted", "withdrawn") as fc.Arbitrary<ConsentEvent["kind"]>,
    level: fc.constantFrom(...visibilityLevelSchema.options),
    occurredAt: dateArb,
    createdAt: dateArb,
  })
  .map(({ level, ...rest }) => ({
    personToken: PERSON,
    ...rest,
    ...(rest.kind === "granted" ? { level } : {}),
  }));

const historyArb = fc.array(consentEventArb, { maxLength: 10 });

/** Fisher–Yates driven by a second arbitrary, to test permutation invariance. */
function permute<T>(items: readonly T[], picks: readonly number[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = (picks[i] ?? 0) % (i + 1);
    const a = out[i] as T;
    out[i] = out[j] as T;
    out[j] = a;
  }
  return out;
}

const stateEntries = (state: ConsentState) =>
  [...state.entries()].sort(([a], [b]) => a.localeCompare(b));

describe("resolveConsentState permutation invariance (fast-check)", () => {
  it("folds any permutation of the same events to the same state", () => {
    fc.assert(
      fc.property(
        historyArb,
        fc.array(fc.nat(), { minLength: 10, maxLength: 10 }),
        (events, picks) => {
          const straight = resolveConsentState(events);
          const shuffled = resolveConsentState(permute(events, picks));
          expect(stateEntries(shuffled)).toEqual(stateEntries(straight));
        },
      ),
    );
  });
});

describe("canDisclose", () => {
  const empty: ConsentState = new Map();
  const request = (viewerOrganizationId: string, level: VisibilityLevel) => ({
    ownerOrganizationId: OWNER_ORGANIZATION,
    viewerOrganizationId,
    level,
  });

  it("same organization: allows full without a consent record", () => {
    expect(canDisclose(request(OWNER_ORGANIZATION, "full"), empty)).toEqual({
      allowed: true,
    });
  });

  it("cross-organization with no grant: denies both anonymous and full", () => {
    expect(canDisclose(request(GRANTEE_A, "anonymous"), empty)).toEqual({ allowed: false });
    expect(canDisclose(request(GRANTEE_A, "full"), empty)).toEqual({ allowed: false });
  });

  it("cross-organization with an anonymous grant: allows anonymous (grant's consentRef), denies full", () => {
    const granted = event({
      kind: "granted",
      level: "anonymous",
      granteeOrganizationId: GRANTEE_A,
    });
    const state = resolveConsentState([granted]);
    expect(canDisclose(request(GRANTEE_A, "anonymous"), state)).toEqual({
      allowed: true,
      consentRef: granted.id,
    });
    expect(canDisclose(request(GRANTEE_A, "full"), state)).toEqual({ allowed: false });
    // The grant names GRANTEE_A only; another organization stays denied.
    expect(canDisclose(request(GRANTEE_B, "anonymous"), state)).toEqual({ allowed: false });
  });

  it("after withdrawal: denies again", () => {
    const state = resolveConsentState([
      event({ kind: "granted", level: "full", granteeOrganizationId: GRANTEE_A }),
      event({ kind: "withdrawn", granteeOrganizationId: GRANTEE_A }),
    ]);
    expect(canDisclose(request(GRANTEE_A, "anonymous"), state)).toEqual({ allowed: false });
    expect(canDisclose(request(GRANTEE_A, "full"), state)).toEqual({ allowed: false });
  });
});

describe("resolveCandidateIdentity (ADR-0200)", () => {
  const empty: ConsentState = new Map();

  it("no grant → the anonymous arm (the deny-by-default floor, never none)", () => {
    expect(resolveCandidateIdentity(empty, GRANTEE_A)).toEqual({ level: "anonymous" });
  });

  it("an anonymous grant does not open the identified arm", () => {
    const state = resolveConsentState([
      event({ kind: "granted", level: "anonymous", granteeOrganizationId: GRANTEE_A }),
    ]);
    expect(resolveCandidateIdentity(state, GRANTEE_A)).toEqual({ level: "anonymous" });
  });

  it("an active full grant opens the identified arm with the grant's consentRef", () => {
    const granted = event({ kind: "granted", level: "full", granteeOrganizationId: GRANTEE_A });
    const state = resolveConsentState([granted]);
    expect(resolveCandidateIdentity(state, GRANTEE_A)).toEqual({
      level: "full",
      consentRef: granted.id,
    });
    // The grant names GRANTEE_A only; another organization stays anonymous.
    expect(resolveCandidateIdentity(state, GRANTEE_B)).toEqual({ level: "anonymous" });
  });

  it("a later withdrawal wins the fold and returns the viewer to anonymous", () => {
    const state = resolveConsentState([
      event({ kind: "granted", level: "full", granteeOrganizationId: GRANTEE_A }),
      event({ kind: "withdrawn", granteeOrganizationId: GRANTEE_A }),
    ]);
    expect(resolveCandidateIdentity(state, GRANTEE_A)).toEqual({ level: "anonymous" });
  });

  it("the owner seat constant can never equal an organization id, so the intra-entity arm cannot fire", () => {
    // PERSON_RECORD_OWNER is not a uuid; canDisclose's same-organization arm
    // compares ids by equality, so a viewer organization (always a uuid)
    // never matches it — the full question stays grant-gated.
    expect(PERSON_RECORD_OWNER).not.toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(
      canDisclose(
        {
          ownerOrganizationId: PERSON_RECORD_OWNER,
          viewerOrganizationId: GRANTEE_A,
          level: "full",
        },
        empty,
      ),
    ).toEqual({ allowed: false });
  });
});

describe("anonymousHandleOf (ADR-0200)", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("is deterministic and short: 4 base-36 uppercase characters", () => {
    const handle = anonymousHandleOf(id);
    expect(handle).toMatch(/^[0-9A-Z]{4}$/);
    expect(anonymousHandleOf(id)).toBe(handle);
  });

  it("distinguishes distinct persons (on these fixtures)", () => {
    expect(anonymousHandleOf(id)).not.toBe(
      anonymousHandleOf("22222222-2222-4222-8222-222222222222"),
    );
  });

  it("keeps the fixed 4-character shape over arbitrary ids (fast-check)", () => {
    fc.assert(
      fc.property(fc.string(), (personId) => /^[0-9A-Z]{4}$/.test(anonymousHandleOf(personId))),
      { numRuns: 200 },
    );
  });
});

describe("canDisclose monotonicity (fast-check)", () => {
  it("the allowed set is downward-closed for arbitrary histories and viewers", () => {
    fc.assert(
      fc.property(
        historyArb,
        fc.constantFrom(OWNER_ORGANIZATION, GRANTEE_A, GRANTEE_B),
        (events, viewerOrganizationId) => {
          const state = resolveConsentState(events);
          const allowed = VISIBILITY_LEVEL_ORDER.map(
            (level) =>
              canDisclose(
                { ownerOrganizationId: OWNER_ORGANIZATION, viewerOrganizationId, level },
                state,
              ).allowed,
          );
          // none is trivially allowed.
          expect(allowed[0]).toBe(true);
          // Downward-closed: allowed at a level implies allowed at every lower level.
          for (let i = 1; i < allowed.length; i++) {
            if (allowed[i]) expect(allowed[i - 1]).toBe(true);
          }
        },
      ),
    );
  });
});

/** Arbitrary VALID canonical profiles (normalized through the schema's defaults). */
const profileArb: fc.Arbitrary<CandidateProfile> = fc
  .record(
    {
      schemaVersion: fc.constantFrom("4.0.0", "4.4.2"),
      basics: fc.record(
        {
          name: fc.constantFrom("Aiko Tanaka", "Ben Ito"),
          label: fc.constantFrom("Web Developer", "SRE"),
          summary: fc.string({ maxLength: 40 }),
        },
        { requiredKeys: ["name"] },
      ),
      work: fc.array(
        fc.record({ name: fc.constantFrom("ACME", "Globex"), position: fc.constant("Engineer") }),
        { maxLength: 2 },
      ),
      skills: fc.array(fc.record({ name: fc.constantFrom("TypeScript", "Rust") }), {
        maxLength: 2,
      }),
      languages: fc.array(
        fc.record({
          language: fc.constant("ja"),
          fluency: fc.constantFrom("fluent", "business") as fc.Arbitrary<"fluent" | "business">,
        }),
        { maxLength: 1 },
      ),
      currentSalary: fc.record({ amount: fc.nat({ max: 20_000_000 }) }),
      mobility: fc.constantFrom("actively_looking", "open_to_move", "not_looking"),
      desiredLocations: fc.constant(["JP-13"]),
    },
    { requiredKeys: ["schemaVersion", "basics"] },
  )
  .map((raw) => candidateProfileSchema.parse(raw));

describe("projectCandidateProfile", () => {
  it("anonymous: parses against the anonymous schema, drops basics, preserves everything else", () => {
    fc.assert(
      fc.property(profileArb, (profile) => {
        const anonymous = projectCandidateProfile(profile, "anonymous");
        expect(anonymousCandidateProfileSchema.safeParse(anonymous).success).toBe(true);
        expect("basics" in anonymous).toBe(false);
        const { basics: _basics, ...nonPii } = profile;
        expect(anonymous).toEqual(nonPii);
      }),
    );
  });

  it("full: is deep-equal identity", () => {
    fc.assert(
      fc.property(profileArb, (profile) => {
        expect(projectCandidateProfile(profile, "full")).toEqual(profile);
      }),
    );
  });

  it("none: yields undefined", () => {
    fc.assert(
      fc.property(profileArb, (profile) => {
        expect(projectCandidateProfile(profile, "none")).toBeUndefined();
      }),
    );
  });
});

describe("projectSnippet (the snippet projection seam)", () => {
  it("property: every level below full hides EVERY string entirely (no partial leak)", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom<VisibilityLevel>(
          ...VISIBILITY_LEVEL_ORDER.filter((level) => level !== "full"),
        ),
        (snippet, level) => {
          expect(projectSnippet(snippet, level)).toBeUndefined();
        },
      ),
    );
  });

  it("property: full is exact identity for every string", () => {
    fc.assert(
      fc.property(fc.string(), (snippet) => {
        expect(projectSnippet(snippet, "full")).toBe(snippet);
      }),
    );
  });
});

describe("stripIntentFields (the ADR-0117 document companion of the intent gate)", () => {
  /** profileArb widened with every intent-field presence combination. */
  const intentfulProfileArb: fc.Arbitrary<CandidateProfile> = fc
    .tuple(
      profileArb,
      fc.record(
        {
          mobility: fc.constantFrom("actively_looking", "open_to_move", "not_looking"),
          sideJobDesire: fc.constantFrom("open" as const, "not_open" as const),
          openToWork: fc.boolean(),
          availability: fc.record(
            {
              earliestStartDate: fc.constant("2026-10"),
              weeklyHours: fc.integer({ min: 1, max: 40 }),
            },
            { requiredKeys: [] },
          ),
        },
        { requiredKeys: [] },
      ),
    )
    .map(([profile, intent]) => ({ ...profile, ...intent }));

  it("property: no intent field survives, EVERY other field is preserved, and the input is untouched", () => {
    fc.assert(
      fc.property(intentfulProfileArb, (document) => {
        const before = structuredClone(document);
        const stripped = stripIntentFields(document);
        for (const key of INTENT_FIELD_KEYS) {
          expect(key in stripped).toBe(false);
        }
        const {
          mobility: _m,
          sideJobDesire: _s,
          availability: _a,
          openToWork: _o,
          ...rest
        } = document;
        expect(stripped).toEqual(rest);
        expect(document).toEqual(before); // pure — never mutates its input
      }),
    );
  });

  it("property: composes with the anonymous projection — the stripped document stays schema-legal with neither basics nor intent", () => {
    fc.assert(
      fc.property(intentfulProfileArb, (document) => {
        const anonymous = stripIntentFields(projectCandidateProfile(document, "anonymous"));
        expect(anonymousCandidateProfileSchema.safeParse(anonymous).success).toBe(true);
        expect("basics" in anonymous).toBe(false);
        for (const key of INTENT_FIELD_KEYS) {
          expect(key in anonymous).toBe(false);
        }
      }),
    );
  });
});

describe("anonymousCandidateProfileSchema", () => {
  const anonymous = () =>
    projectCandidateProfile(
      candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Aiko Tanaka" },
        skills: [{ name: "TypeScript" }],
      }),
      "anonymous",
    );

  it("is strict at every nesting level (recursive strict-walk) and rejects unknown keys", () => {
    const objects = collectObjectDefs(anonymousCandidateProfileSchema);
    expect(objects.length).toBeGreaterThanOrEqual(5);
    for (const def of objects) {
      expect(catchallType(def)).toBe("never");
    }
    expect(
      anonymousCandidateProfileSchema.safeParse({ ...anonymous(), unknownKey: 1 }).success,
    ).toBe(false);
    // ... including nested levels.
    const nested = anonymous();
    expect(
      anonymousCandidateProfileSchema.safeParse({
        ...nested,
        skills: [{ ...nested.skills?.[0], secretNote: "x" }],
      }).success,
    ).toBe(false);
  });

  it("rejects a reintroduced basics block (PII cannot sneak back in)", () => {
    expect(
      anonymousCandidateProfileSchema.safeParse({ ...anonymous(), basics: { name: "Aiko" } })
        .success,
    ).toBe(false);
  });

  it("accepts any 4.x schemaVersion, rejects other majors and non-SemVer", () => {
    const withVersion = (schemaVersion: string) =>
      anonymousCandidateProfileSchema.safeParse({ ...anonymous(), schemaVersion }).success;
    expect(withVersion("4.7.9")).toBe(true);
    expect(withVersion("1.12.0")).toBe(false);
    expect(withVersion("2.6.0")).toBe(false);
    expect(withVersion("3.7.9")).toBe(false);
    expect(withVersion("5.0.0")).toBe(false);
    expect(withVersion("v1")).toBe(false);
  });
});

describe("grantConsentInputSchema / withdrawConsentInputSchema boundary gates", () => {
  const grant = {
    personId: PERSON,
    actorPersonId: PERSON,
    granteeOrganizationId: GRANTEE_A,
    level: "anonymous" as const,
  };

  it("grant accepts exactly the grantable levels (anonymous, full)", () => {
    expect(grantConsentInputSchema.safeParse(grant).success).toBe(true);
    expect(grantConsentInputSchema.safeParse({ ...grant, level: "full" }).success).toBe(true);
  });

  it('grant rejects level "none" and arbitrary strings — removing visibility is withdrawConsent', () => {
    expect(grantConsentInputSchema.safeParse({ ...grant, level: "none" }).success).toBe(false);
    expect(grantConsentInputSchema.safeParse({ ...grant, level: "public" }).success).toBe(false);
    expect(
      grantConsentInputSchema.safeParse({
        personId: PERSON,
        actorPersonId: PERSON,
        granteeOrganizationId: GRANTEE_A,
      }).success,
    ).toBe(false);
  });

  it("withdraw rejects a level key (strict: a withdrawal never carries a level)", () => {
    const withdraw = { personId: PERSON, actorPersonId: PERSON, granteeOrganizationId: GRANTEE_A };
    expect(withdrawConsentInputSchema.safeParse(withdraw).success).toBe(true);
    expect(withdrawConsentInputSchema.safeParse({ ...withdraw, level: "anonymous" }).success).toBe(
      false,
    );
  });

  it("requires actorPersonId — the legacy shape without the actor fails to parse (strict)", () => {
    const { actorPersonId: _grantActor, ...legacyGrant } = grant;
    expect(grantConsentInputSchema.safeParse(legacyGrant).success).toBe(false);
    expect(
      withdrawConsentInputSchema.safeParse({ personId: PERSON, granteeOrganizationId: GRANTEE_A })
        .success,
    ).toBe(false);
  });

  it("actor = subject is the choke point's check, not Zod's — a mismatched actor still parses", () => {
    // The mismatch must reach the choke point so it refuses `not_self` by pure
    // comparison (before any DB access) — a ZodError here would fork the path.
    expect(grantConsentInputSchema.safeParse({ ...grant, actorPersonId: GRANTEE_A }).success).toBe(
      true,
    );
  });

  it("ids stay plain strings — garbage ids reach the choke point's typed refusal, never a ZodError", () => {
    expect(grantConsentInputSchema.safeParse({ ...grant, personId: "not-a-uuid" }).success).toBe(
      true,
    );
    expect(
      withdrawConsentInputSchema.safeParse({
        personId: PERSON,
        actorPersonId: PERSON,
        granteeOrganizationId: "garbage",
      }).success,
    ).toBe(true);
  });
});

describe("sharedContactsSchema (the employer-facing contact read)", () => {
  it("accepts an empty object, either channel alone, and both", () => {
    for (const value of [
      {},
      { email: "hanako@example.com" },
      { phone: "+818012345678" },
      { email: "hanako@example.com", phone: "+818012345678" },
    ]) {
      expect(sharedContactsSchema.parse(value)).toEqual(value);
    }
  });

  it("is strict and bounded: an unknown key, a malformed email, and an over-long value are rejected", () => {
    for (const value of [
      { email: "hanako@example.com", note: "x" },
      { email: "not-an-address" },
      { email: `${"a".repeat(EMAIL_MAX_LENGTH)}@example.com` },
      { phone: "+".padEnd(SHARED_PHONE_MAX_LENGTH + 1, "1") },
    ]) {
      expect(sharedContactsSchema.safeParse(value).success).toBe(false);
    }
    expect(
      sharedContactsSchema.safeParse({ phone: "+".padEnd(SHARED_PHONE_MAX_LENGTH, "1") }).success,
    ).toBe(true);
  });

  it("the phone ceiling is the persons column's figure (+ and 15 E.164 digits), re-exported from the index", () => {
    expect(SHARED_PHONE_MAX_LENGTH).toBe(16);
    expect(schemaIndex.SHARED_PHONE_MAX_LENGTH).toBe(SHARED_PHONE_MAX_LENGTH);
    expect(schemaIndex.sharedContactsSchema).toBe(sharedContactsSchema);
  });
});
