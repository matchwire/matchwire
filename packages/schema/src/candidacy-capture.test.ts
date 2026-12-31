import { describe, expect, it } from "vitest";
import { CANDIDACY_CAPTURE_MAP } from "./candidacy-capture";

describe("candidacy -> capture mapping convention", () => {
  it.each(["applied", "screening_passed", "interviewing", "offered"] as const)(
    "%s is an explicit non-mapping pipeline move",
    (state) => {
      expect(CANDIDACY_CAPTURE_MAP[state]).toEqual({ capture: "none" });
    },
  );

  it("accepted emits an agreed outcome", () => {
    expect(CANDIDACY_CAPTURE_MAP.accepted).toEqual({
      capture: "match_outcomes",
      kind: "agreed",
    });
  });

  it("converted emits a hired outcome", () => {
    expect(CANDIDACY_CAPTURE_MAP.converted).toEqual({
      capture: "match_outcomes",
      kind: "hired",
    });
  });

  it("withdrawn and declined emit the matching match_outcomes kinds", () => {
    expect(CANDIDACY_CAPTURE_MAP.withdrawn).toEqual({
      capture: "match_outcomes",
      kind: "withdrawn",
    });
    expect(CANDIDACY_CAPTURE_MAP.declined).toEqual({ capture: "match_outcomes", kind: "declined" });
  });
});
