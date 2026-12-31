import { describe, expect, it } from "vitest";
import type { InterviewEvaluationRowView } from "../../employer-decisions.server";
import { orderedAspectLabels } from "./interview-evaluation-rail";

const entry = (
  requestId: string,
  aspects: { aspect: string; answer: string }[],
): InterviewEvaluationRowView => ({
  requestId,
  evaluatorPersonId: requestId,
  evaluatorName: "Eve Reviewer",
  self: false,
  requestedAt: "2026-07-10T03:00:00.000Z",
  lastRemindedAt: null,
  submitted: true,
  grade: null,
  aspectAnswers: aspects.map((a) => ({
    aspect: a.aspect,
    type: "text" as const,
    answer: a.answer,
  })),
  note: null,
});

describe("orderedAspectLabels", () => {
  it("orders answered definitions first then unmatched snapshots in encounter order, omitting unanswered definitions", () => {
    const labels = orderedAspectLabels(
      ["Question A", "Question B", "Question C"],
      [
        entry("r1", [
          { aspect: "Former question Z", answer: "z" },
          { aspect: "Question B", answer: "b" },
        ]),
        entry("r2", [
          { aspect: "Question A", answer: "a" },
          { aspect: "Former question Y", answer: "y" },
        ]),
      ],
    );
    // Question C has no answers and no block. The rest keep their original order (Z before Y).
    expect(labels).toEqual(["Question A", "Question B", "Former question Z", "Former question Y"]);
  });

  it("returns nothing without answers and preserves answer order without definitions", () => {
    expect(orderedAspectLabels(["Question A"], [])).toEqual([]);
    expect(
      orderedAspectLabels([], [entry("r1", [{ aspect: "Old question", answer: "x" }])]),
    ).toEqual(["Old question"]);
  });
});
