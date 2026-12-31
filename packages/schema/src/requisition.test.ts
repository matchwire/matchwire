import { describe, expect, it } from "vitest";
import {
  canTransitionRequisition,
  displayRequisitionState,
  isClosedRequisitionState,
  type RequisitionState,
  requisitionStateSchema,
} from "./requisition";

const ALL_STATES = requisitionStateSchema.options;

/** The documented edge set (spec req. 6) — the test's independent truth. */
const ALLOWED: ReadonlySet<`${RequisitionState}->${RequisitionState}`> = new Set([
  "open->on_hold",
  "open->filled",
  "open->closed",
  "on_hold->open",
  "on_hold->filled",
  "on_hold->closed",
  "filled->open",
  "closed->open",
]);

describe("requisition enum gates", () => {
  it("requisitionStateSchema accepts exactly the documented value set", () => {
    expect([...ALL_STATES]).toEqual(["open", "on_hold", "filled", "closed"]);
    for (const bad of ["", "OPEN", "paused", "draft", "42"]) {
      expect(requisitionStateSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("requisition transition table", () => {
  it("canTransitionRequisition matches the documented edges over all 4x4 pairs", () => {
    for (const from of ALL_STATES) {
      for (const to of ALL_STATES) {
        expect(canTransitionRequisition({ from, to }), `${from} -> ${to}`).toBe(
          ALLOWED.has(`${from}->${to}`),
        );
      }
    }
  });
});

describe("displayRequisitionState decision table", () => {
  it("unpublished jobs with hires derive filled from open and on_hold (rule 2)", () => {
    for (const raw of ["open", "on_hold"] as const) {
      expect(
        displayRequisitionState({
          requisitionState: raw,
          published: false,
          hasConvertedHire: true,
        }),
      ).toBe("filled");
    }
  });

  it("published jobs or jobs without hires retain raw state and republication clears the override (rule 3)", () => {
    expect(
      displayRequisitionState({
        requisitionState: "open",
        published: true,
        hasConvertedHire: true,
      }),
    ).toBe("open");
    expect(
      displayRequisitionState({
        requisitionState: "open",
        published: false,
        hasConvertedHire: false,
      }),
    ).toBe("open");
    expect(
      displayRequisitionState({
        requisitionState: "on_hold",
        published: true,
        hasConvertedHire: true,
      }),
    ).toBe("on_hold");
  });

  it("explicit filled and closed states always take precedence (rule 1)", () => {
    for (const raw of ["filled", "closed"] as const) {
      for (const published of [true, false]) {
        for (const hasConvertedHire of [true, false]) {
          expect(
            displayRequisitionState({ requisitionState: raw, published, hasConvertedHire }),
          ).toBe(raw);
        }
      }
    }
  });

  it("isClosedRequisitionState accepts only filled and closed", () => {
    expect(ALL_STATES.filter((state) => isClosedRequisitionState(state))).toEqual([
      "filled",
      "closed",
    ]);
  });
});
