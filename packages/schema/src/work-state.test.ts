import { describe, expect, it } from "vitest";
import { EVALUATION_GRADES } from "./evaluation";
import {
  PROGRESS_WORK_STATES,
  topProgressWorkState,
  WORK_STATES,
  type WorkState,
  workStateFilterSchema,
  workStateSchema,
} from "./work-state";

/**
 * `WORK_STATES` round-trips its Zod mirror, the filter registry is exactly
 * `all` + the five states, the label-map pattern stays compile-time
 * exhaustive, and the chip rule resolves the most advanced progress state
 * (the `thread-workstate.test` shape).
 */

describe("workStateSchema", () => {
  it("round-trips every declared state", () => {
    expect(workStateSchema.options).toEqual([
      "unevaluated",
      "evaluated",
      "considering",
      "in_contact",
      "decision_pending",
    ]);
  });

  it("rejects anything outside the vocabulary", () => {
    for (const garbage of [
      "",
      "EVALUATED",
      "contacted",
      "scouted",
      "unknown",
      0,
      null,
      undefined,
    ]) {
      expect(workStateSchema.safeParse(garbage).success).toBe(false);
    }
  });

  it("a Record<WorkState, string> label map is compile-time exhaustive", () => {
    // Removing any key below is a type error — the web tier's label module
    // relies on exactly this exhaustiveness.
    const labels: Record<WorkState, string> = {
      unevaluated: "Unevaluated",
      evaluated: "Evaluated",
      considering: "Under consideration",
      in_contact: "In contact",
      decision_pending: "Awaiting decision",
    };
    void labels;
  });

  it("keeps the two axes separated: progress states are work states, never evaluation grades", () => {
    for (const state of PROGRESS_WORK_STATES) {
      expect(WORK_STATES).toContain(state);
    }
    // “Under consideration” is a derived work state — the evaluation grade axis stays
    // exactly S/A/B (the retired under consideration grade must not come back).
    expect(EVALUATION_GRADES).toEqual(["S", "A", "B"]);
    for (const grade of EVALUATION_GRADES) {
      expect(WORK_STATES).not.toContain(grade);
    }
  });
});

describe("workStateFilterSchema", () => {
  it("is exactly `all` plus the five states, in registry order", () => {
    expect(workStateFilterSchema.options).toEqual([
      "all",
      "unevaluated",
      "evaluated",
      "considering",
      "in_contact",
      "decision_pending",
    ]);
  });

  it("rejects unknown filter values (callers fold them to `all`)", () => {
    for (const garbage of ["", "ALL", "scouted", "age", "gender", 0, null, undefined]) {
      expect(workStateFilterSchema.safeParse(garbage).success).toBe(false);
    }
  });
});

describe("topProgressWorkState", () => {
  it("resolves the most advanced progress state: decision_pending > in_contact > considering > none", () => {
    expect(
      topProgressWorkState({ considering: false, inContact: false, decisionPending: false }),
    ).toBeNull();
    expect(
      topProgressWorkState({ considering: true, inContact: false, decisionPending: false }),
    ).toBe("considering");
    expect(
      topProgressWorkState({ considering: true, inContact: true, decisionPending: false }),
    ).toBe("in_contact");
    expect(
      topProgressWorkState({ considering: false, inContact: true, decisionPending: true }),
    ).toBe("decision_pending");
    expect(
      topProgressWorkState({ considering: true, inContact: true, decisionPending: true }),
    ).toBe("decision_pending");
  });
});
