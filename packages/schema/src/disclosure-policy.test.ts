import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  contactSubjectSchema,
  DISCLOSURE_POLICY_DEFAULTS,
  type DisclosurePolicyEvent,
  disclosurePolicyFor,
  disclosurePolicySchema,
  disclosureSubjectSchema,
  type IdentityRecordForPair,
  mutualOpensName,
  resolveDisclosurePolicies,
} from "./disclosure-policy";
import { contactGrantTriggerSchema, identityGrantTriggerSchema } from "./disclosure";
import { materialDisclosurePolicySchema } from "./material-disclosure";

function event(overrides: Partial<DisclosurePolicyEvent>): DisclosurePolicyEvent {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    personToken: "11111111-1111-4111-8111-111111111111",
    subject: "identity",
    policy: "on_match",
    occurredAt: new Date("2026-09-01T00:00:00Z"),
    createdAt: new Date("2026-09-01T00:00:00Z"),
    ...overrides,
  };
}

describe("person-level disclosure-policy vocabulary", () => {
  it("shares the material policy enum verbatim (no new level, ADR-0067)", () => {
    expect(disclosurePolicySchema.options).toEqual(materialDisclosurePolicySchema.options);
  });

  it("locks the subject vocabulary and its defaults (identity on match, contacts on scheduling — D-007)", () => {
    expect(disclosureSubjectSchema.options).toEqual(["identity", "email", "phone"]);
    expect(contactSubjectSchema.options).toEqual(["email", "phone"]);
    expect(DISCLOSURE_POLICY_DEFAULTS).toEqual({
      identity: "on_match",
      email: "on_scheduling",
      phone: "on_scheduling",
    });
  });

  it("locks the grant-trigger vocabulary (stored values — irreversible)", () => {
    expect(identityGrantTriggerSchema.options).toEqual([
      "application",
      "mutual_interest",
      "scheduling",
      "interview_passed",
    ]);
    expect(contactGrantTriggerSchema.options).toEqual([
      ...identityGrantTriggerSchema.options,
      "request",
    ]);
    expect(identityGrantTriggerSchema.safeParse("request").success).toBe(false);
  });

  it("resolves a subject with no events to its default", () => {
    expect(disclosurePolicyFor(resolveDisclosurePolicies([]), "identity")).toBe("on_match");
    expect(disclosurePolicyFor(resolveDisclosurePolicies([]), "email")).toBe("on_scheduling");
    expect(disclosurePolicyFor(resolveDisclosurePolicies([]), "phone")).toBe("on_scheduling");
  });

  it("folds latest-wins per subject, and a contact subject's row never moves another subject", () => {
    const state = resolveDisclosurePolicies([
      event({ id: "00000000-0000-4000-8000-000000000001", policy: "private" }),
      event({
        id: "00000000-0000-4000-8000-000000000002",
        policy: "on_interview_passed",
        occurredAt: new Date("2026-09-02T00:00:00Z"),
        createdAt: new Date("2026-09-02T00:00:00Z"),
      }),
      event({
        id: "00000000-0000-4000-8000-000000000003",
        subject: "phone",
        policy: "private",
        occurredAt: new Date("2026-09-03T00:00:00Z"),
        createdAt: new Date("2026-09-03T00:00:00Z"),
      }),
    ]);
    expect(disclosurePolicyFor(state, "identity")).toBe("on_interview_passed");
    expect(disclosurePolicyFor(state, "phone")).toBe("private");
    expect(disclosurePolicyFor(state, "email")).toBe("on_scheduling");
  });

  it("is invariant under permutation of the same events", () => {
    const events = [
      event({ id: "00000000-0000-4000-8000-000000000001", policy: "private" }),
      event({
        id: "00000000-0000-4000-8000-000000000002",
        policy: "on_scheduling",
        occurredAt: new Date("2026-09-01T00:00:00Z"),
        createdAt: new Date("2026-09-01T01:00:00Z"),
      }),
      event({
        id: "00000000-0000-4000-8000-000000000003",
        policy: "on_match",
        occurredAt: new Date("2026-08-31T00:00:00Z"),
      }),
    ];
    const baseline = disclosurePolicyFor(resolveDisclosurePolicies(events), "identity");
    fc.assert(
      fc.property(fc.shuffledSubarray(events, { minLength: 3 }), (shuffled) => {
        expect(disclosurePolicyFor(resolveDisclosurePolicies(shuffled), "identity")).toBe(baseline);
      }),
    );
  });

  it("refuses a multi-person fold loudly", () => {
    expect(() =>
      resolveDisclosurePolicies([
        event({}),
        event({
          id: "00000000-0000-4000-8000-000000000002",
          personToken: "22222222-2222-4222-8222-222222222222",
        }),
      ]),
    ).toThrow(RangeError);
  });
});

describe("mutualOpensName — the one rule the interest screens name the disclosure by (D-040)", () => {
  const RECORDS: readonly IdentityRecordForPair[] = ["full", "anonymous", "withdrawn", "none"];

  it("is true exactly for on_match over a record a mutual would open (none)", () => {
    for (const policy of materialDisclosurePolicySchema.options) {
      for (const record of RECORDS) {
        expect(mutualOpensName(policy, record), `${policy} × ${record}`).toBe(
          policy === "on_match" && record === "none",
        );
      }
    }
  });
});
