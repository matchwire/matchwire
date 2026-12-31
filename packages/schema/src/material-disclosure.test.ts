import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canDiscloseMaterial,
  MATERIAL_DISCLOSURE_POLICY_DEFAULT,
  MATERIAL_MILESTONE_REACH_ORDER,
  type MaterialConsentEvent,
  type MaterialConsentState,
  materialDisclosurePolicySchema,
  materialMilestoneSchema,
  milestoneReachAtLeast,
  policyMilestone,
  resolveMaterialConsentState,
} from "./material-disclosure";
import { visibilityLevelSchema } from "./disclosure";
import { isMaterialDisclosureSourceKind, MATERIAL_DISCLOSURE_SOURCE_KINDS } from "./import-source";

describe("material disclosure vocabulary", () => {
  it("locks the stored-original source kinds and excludes public coordinates", () => {
    expect(MATERIAL_DISCLOSURE_SOURCE_KINDS).toEqual([
      "file_json_resume",
      "file_document",
      "pasted_text",
    ]);
    expect(isMaterialDisclosureSourceKind("file_document")).toBe(true);
    expect(isMaterialDisclosureSourceKind("url")).toBe(false);
    expect(isMaterialDisclosureSourceKind("lapras")).toBe(false);
  });
  it("locks the policy and milestone enums (stored values — irreversible)", () => {
    expect(materialDisclosurePolicySchema.options).toEqual([
      "private",
      "on_match",
      "on_scheduling",
      "on_interview_passed",
    ]);
    expect(materialMilestoneSchema.options).toEqual(["match", "scheduling", "interview_passed"]);
    expect(MATERIAL_DISCLOSURE_POLICY_DEFAULT).toBe("private");
  });

  it("maps each milestone policy to its milestone; private never auto-opens", () => {
    expect(policyMilestone("private")).toBeNull();
    expect(policyMilestone("on_match")).toBe("match");
    expect(policyMilestone("on_scheduling")).toBe("scheduling");
    expect(policyMilestone("on_interview_passed")).toBe("interview_passed");
  });

  it("orders reach none < match < scheduling < interview_passed", () => {
    expect(MATERIAL_MILESTONE_REACH_ORDER).toEqual([
      "none",
      "match",
      "scheduling",
      "interview_passed",
    ]);
    for (const [i, reached] of MATERIAL_MILESTONE_REACH_ORDER.entries()) {
      for (const floor of materialMilestoneSchema.options) {
        expect(milestoneReachAtLeast(reached, floor), `${reached} >= ${floor}`).toBe(
          i >= MATERIAL_MILESTONE_REACH_ORDER.indexOf(floor),
        );
      }
    }
  });
});

const PERSON = "11111111-1111-4111-8111-111111111111";
const MATERIAL_A = "22222222-2222-4222-8222-222222222222";
const MATERIAL_B = "33333333-3333-4333-8333-333333333333";
const ORG_A = "44444444-4444-4444-8444-444444444444";
const ORG_B = "55555555-5555-4555-8555-555555555555";

let eventSeq = 0;
function event(over: Partial<MaterialConsentEvent> & Pick<MaterialConsentEvent, "kind">) {
  eventSeq += 1;
  const at = new Date(Date.UTC(2026, 0, 1) + eventSeq * 60_000);
  return {
    id: crypto.randomUUID(),
    personToken: PERSON,
    materialId: MATERIAL_A,
    occurredAt: at,
    createdAt: at,
    ...over,
  } satisfies MaterialConsentEvent;
}

describe("resolveMaterialConsentState", () => {
  it("defaults to private with no companies for a material with no policy event", () => {
    const state = resolveMaterialConsentState([
      event({ kind: "company_granted", granteeOrganizationId: ORG_A }),
    ]);
    expect(state.get(MATERIAL_A)?.policy).toBe(MATERIAL_DISCLOSURE_POLICY_DEFAULT);
    expect(state.get(MATERIAL_A)?.companies.get(ORG_A)).toBe("granted");
  });

  it("latest policy_set wins per material; axes stay independent per material and company", () => {
    const state = resolveMaterialConsentState([
      event({ kind: "policy_set", policy: "on_match" }),
      event({ kind: "policy_set", policy: "on_scheduling" }),
      event({ kind: "policy_set", policy: "on_match", materialId: MATERIAL_B }),
      event({ kind: "company_granted", granteeOrganizationId: ORG_A }),
      event({ kind: "company_withdrawn", granteeOrganizationId: ORG_A }),
      event({ kind: "company_granted", granteeOrganizationId: ORG_B }),
    ]);
    expect(state.get(MATERIAL_A)?.policy).toBe("on_scheduling");
    expect(state.get(MATERIAL_B)?.policy).toBe("on_match");
    expect(state.get(MATERIAL_A)?.companies.get(ORG_A)).toBe("withdrawn");
    expect(state.get(MATERIAL_A)?.companies.get(ORG_B)).toBe("granted");
    expect(state.get(MATERIAL_B)?.companies.size).toBe(0);
  });

  it("reads a policy_set as a policy even when a grantee rides along, never as a company share", () => {
    const state = resolveMaterialConsentState([
      event({ kind: "policy_set", policy: "on_match", granteeOrganizationId: ORG_A }),
    ]);
    expect(state.get(MATERIAL_A)?.policy).toBe("on_match");
    expect(state.get(MATERIAL_A)?.companies.size).toBe(0);
  });

  it("throws on events from more than one person", () => {
    expect(() =>
      resolveMaterialConsentState([
        event({ kind: "policy_set", policy: "private" }),
        event({ kind: "policy_set", policy: "private", personToken: crypto.randomUUID() }),
      ]),
    ).toThrow(RangeError);
  });
});

/** Small date pool so occurredAt/createdAt ties actually occur. */
const dateArb = fc
  .integer({ min: 0, max: 3 })
  .map((step) => new Date(Date.UTC(2026, 0, 1) + step * 60_000));

const materialEventArb: fc.Arbitrary<MaterialConsentEvent> = fc
  .record({
    id: fc.uuid(),
    materialId: fc.constantFrom(MATERIAL_A, MATERIAL_B),
    kind: fc.constantFrom("policy_set", "company_granted", "company_withdrawn") as fc.Arbitrary<
      MaterialConsentEvent["kind"]
    >,
    policy: fc.constantFrom(...materialDisclosurePolicySchema.options),
    granteeOrganizationId: fc.constantFrom(ORG_A, ORG_B),
    occurredAt: dateArb,
    createdAt: dateArb,
  })
  .map(({ policy, granteeOrganizationId, ...rest }) => ({
    personToken: PERSON,
    ...rest,
    ...(rest.kind === "policy_set" ? { policy } : { granteeOrganizationId }),
  }));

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

const stateEntries = (state: MaterialConsentState) =>
  [...state.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([materialId, material]) => ({
      materialId,
      policy: material.policy,
      companies: [...material.companies.entries()].sort(([a], [b]) => a.localeCompare(b)),
    }));

describe("resolveMaterialConsentState permutation invariance (fast-check)", () => {
  it("folds any permutation of the same events to the same state", () => {
    fc.assert(
      fc.property(
        fc.array(materialEventArb, { maxLength: 10 }),
        fc.array(fc.nat(), { minLength: 10, maxLength: 10 }),
        (events, picks) => {
          const straight = resolveMaterialConsentState(events);
          const shuffled = resolveMaterialConsentState(permute(events, picks));
          expect(stateEntries(shuffled)).toEqual(stateEntries(straight));
        },
      ),
    );
  });
});

describe("canDiscloseMaterial", () => {
  it("opens exactly on a standing grant at full — the whole input domain (fast-check)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...visibilityLevelSchema.options),
        fc.constantFrom("granted", "withdrawn", undefined),
        (level, companyState) => {
          expect(canDiscloseMaterial({ level, companyState })).toEqual(
            level === "full" && companyState === "granted" ? { open: true } : { open: false },
          );
        },
      ),
    );
  });

  it("takes no policy and no milestone input — a policy change cannot move the gate", () => {
    // @ts-expect-error A policy cannot override the person's grant.
    canDiscloseMaterial({ level: "full", companyState: "granted", policy: "on_match" });
    // @ts-expect-error Reaching a milestone cannot authorize disclosure.
    canDiscloseMaterial({ level: "full", companyState: "granted", milestone: "match" });
  });
});
