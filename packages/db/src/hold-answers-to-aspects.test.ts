import type { JobEvalAspect } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { EvaluationRequestRefusedError, holdAnswersToAspects } from "./evaluation-requests";

/**
 * The pairing rule both recording surfaces share: with the names a sender
 * answered, each answer is held to the aspect of its name, wherever that
 * aspect now stands; without them, to the aspect at its index.
 */

const text = (label: string, required = false): JobEvalAspect => ({
  type: "text",
  label,
  required,
});
const answer = (body: string) => ({ type: "text" as const, answer: body });

function refusalOf(run: () => unknown): EvaluationRequestRefusedError {
  try {
    run();
  } catch (error) {
    if (error instanceof EvaluationRequestRefusedError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("holdAnswersToAspects by name", () => {
  it("matches reordered answers to names and returns the criteria in saved order", () => {
    expect(
      holdAnswersToAspects(
        [text("Concerns"), text("Technical depth")],
        [answer("Depth answer"), answer("Concerns answer")],
        ["Technical depth", "Concerns"],
      ),
    ).toEqual([
      { aspect: "Concerns", type: "text", answer: "Concerns answer" },
      { aspect: "Technical depth", type: "text", answer: "Depth answer" },
    ]);
  });

  it("rejects answers to removed criteria as aspects_changed but skips empty answers", () => {
    const gone = ["Technical depth", "Concerns"];
    expect(
      refusalOf(() =>
        holdAnswersToAspects(
          [text("Concerns")],
          [answer("Depth answer"), answer("Concerns answer")],
          gone,
        ),
      ).reason,
    ).toBe("aspects_changed");
    expect(
      holdAnswersToAspects([text("Concerns")], [null, answer("Concerns answer")], gone),
    ).toEqual([{ aspect: "Concerns", type: "text", answer: "Concerns answer" }]);
  });

  it("rejects unseen required criteria as aspects_changed and leaves optional ones unanswered", () => {
    expect(
      refusalOf(() =>
        holdAnswersToAspects(
          [text("Concerns"), text("Added required item", true)],
          [answer("Answer")],
          ["Concerns"],
        ),
      ).reason,
    ).toBe("aspects_changed");
    expect(
      holdAnswersToAspects(
        [text("Added optional item"), text("Concerns")],
        [answer("Answer")],
        ["Concerns"],
      ),
    ).toEqual([{ aspect: "Concerns", type: "text", answer: "Answer" }]);
  });

  it("reports missing required answers by position in the submitted names", () => {
    const refusal = refusalOf(() =>
      holdAnswersToAspects(
        [text("Concerns", true), text("Technical depth")],
        [answer("Depth answer"), null],
        ["Technical depth", "Concerns"],
      ),
    );
    expect(refusal.reason).toBe("required_unanswered");
    expect(refusal.missingIndices).toEqual([1]);
  });

  it("throws ZodError for duplicate names or excess answers", () => {
    expect(() =>
      holdAnswersToAspects(
        [text("Concerns")],
        [answer("a"), answer("b")],
        ["Concerns", "Concerns"],
      ),
    ).toThrow(ZodError);
    expect(() =>
      holdAnswersToAspects([text("Concerns")], [answer("a"), answer("b")], ["Concerns"]),
    ).toThrow(ZodError);
  });

  it("falls back to index matching without names and discards answers beyond the criteria count", () => {
    expect(
      holdAnswersToAspects(
        [text("Concerns"), text("Technical depth")],
        [answer("First item"), null, answer("Extra")],
      ),
    ).toEqual([{ aspect: "Concerns", type: "text", answer: "First item" }]);
  });
});
