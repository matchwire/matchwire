import { describe, expect, expectTypeOf, it } from "vitest";
import * as matchEligibility from "./match-eligibility";
import {
  countMatchExclusions,
  MATCH_EXCLUSION_REASONS,
  type MatchExclusionCounts,
} from "./match-eligibility";

describe("countMatchExclusions type and vocabulary contract", () => {
  it("the reason enum is exactly the engine's countable load gates", () => {
    expect([...MATCH_EXCLUSION_REASONS]).toEqual([
      "active_candidacy_elsewhere",
      "closed_org_member",
      "declined",
      "self",
      "no_profile_material",
      "no_desired_locations",
      "job_rule_hit",
    ]);
  });

  it("the refusal, the derived current employer, the private-condition reject and the intentions are uncounted by design: no reason name carries their vocabulary", () => {
    // A count that distinguishes a refusal could reveal the candidate's decision.
    const BANNED_TOKENS = [
      "refus",
      "block",
      "non_match",
      "Exclude from matching",
      "current_employer",
      "employer",
      "Current job",
      "reject",
      "condition",
      "private",
      "intent",
    ] as const;
    for (const reason of MATCH_EXCLUSION_REASONS) {
      for (const token of BANNED_TOKENS) {
        expect(reason.includes(token), `"${reason}" must not carry "${token}"`).toBe(false);
      }
    }
  });

  it("the return type is Record<reason, number> — numbers only, no ids, no rows", () => {
    expectTypeOf<MatchExclusionCounts>().toEqualTypeOf<
      Record<
        | "active_candidacy_elsewhere"
        | "closed_org_member"
        | "declined"
        | "self"
        | "no_profile_material"
        | "no_desired_locations"
        | "job_rule_hit",
        number
      >
    >();
    expectTypeOf(countMatchExclusions).returns.toEqualTypeOf<Promise<MatchExclusionCounts>>();
  });

  it("the module surface has no person-enumerating export", () => {
    expect(Object.keys(matchEligibility).sort()).toEqual([
      "MATCH_EXCLUSION_REASONS",
      "candidateDesiredLocationsSql",
      "candidateMatchingIntentSql",
      "candidateProfileMaterialSql",
      "conditionPredicatesAllTrueSql",
      "countMatchExclusions",
      "jobConditionRejectSql",
      "matchEligibilitySql",
      "privateConditionRejectSql",
    ]);
  });
});
