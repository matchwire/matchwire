import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  evaluationAspectLabelsSchema,
  EVALUATION_REQUEST_ITEMS_MAX,
  EVALUATION_TEXT_ANSWER_MAX_LENGTH,
  evaluationAspectAnswerInputSchema,
  evaluationAspectAnswerSchema,
  evaluationRequestItemEvaluationSchema,
  evaluationRequestOriginSchema,
  evaluationRequestPageEntrySchema,
  evaluationRequestSchema,
  personItemEvaluationSchema,
  requestEvaluationInputSchema,
  resolveEvaluationRequestStatus,
} from "./evaluation-request";

/**
 * The input contract's dedupe/limit gates and the derived-status pure fold
 * shared by DB and UI.
 */

const baseInput = () => ({
  jobId: randomUUID(),
  requesterPersonId: randomUUID(),
  evaluatorPersonId: randomUUID(),
  personIds: [randomUUID()],
});

describe("requestEvaluationInputSchema", () => {
  it("dedupes duplicate personIds silently, preserving first-seen order", () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const parsed = requestEvaluationInputSchema.parse({
      ...baseInput(),
      personIds: [a, b, a, b, a],
    });
    expect(parsed.personIds).toEqual([a, b]);
  });

  it("refuses an empty candidate set and more than 100 RAW ids (even when they dedupe under the cap)", () => {
    expect(() =>
      requestEvaluationInputSchema.parse({ ...baseInput(), personIds: [] }),
    ).toThrowError();
    const one = randomUUID();
    const overCap = Array.from({ length: EVALUATION_REQUEST_ITEMS_MAX + 1 }, () => one);
    expect(() =>
      requestEvaluationInputSchema.parse({ ...baseInput(), personIds: overCap }),
    ).toThrowError();
  });

  it("accepts exactly 100 ids; refuses unknown keys — the retired message field among them", () => {
    const ids = Array.from({ length: EVALUATION_REQUEST_ITEMS_MAX }, () => randomUUID());
    expect(
      requestEvaluationInputSchema.parse({
        jobId: randomUUID(),
        requesterPersonId: randomUUID(),
        evaluatorPersonId: randomUUID(),
        personIds: ids,
      }).personIds,
    ).toHaveLength(EVALUATION_REQUEST_ITEMS_MAX);
    expect(
      requestEvaluationInputSchema.safeParse({
        jobId: randomUUID(),
        requesterPersonId: randomUUID(),
        evaluatorPersonId: randomUUID(),
        personIds: ids,
        message: "x",
      }).success,
    ).toBe(false);
  });
});

describe("resolveEvaluationRequestStatus", () => {
  it("is open while any item is unevaluated", () => {
    expect(
      resolveEvaluationRequestStatus({
        canceledAt: null,
        items: [{ evaluated: true }, { evaluated: false }],
      }),
    ).toBe("open");
  });

  it("is completed when every item is evaluated (and there is at least one)", () => {
    expect(
      resolveEvaluationRequestStatus({
        canceledAt: null,
        items: [{ evaluated: true }, { evaluated: true }],
      }),
    ).toBe("completed");
    // Defensive: an itemless snapshot is open, never vacuously completed.
    expect(resolveEvaluationRequestStatus({ canceledAt: null, items: [] })).toBe("open");
  });

  it("canceled beats completed — a cancel stamp wins even when every item is evaluated", () => {
    expect(
      resolveEvaluationRequestStatus({
        canceledAt: new Date(),
        items: [{ evaluated: true }],
      }),
    ).toBe("canceled");
    expect(
      resolveEvaluationRequestStatus({
        canceledAt: "2026-07-11T00:00:00.000Z",
        items: [{ evaluated: false }],
      }),
    ).toBe("canceled");
  });
});

describe("evaluationRequestItemEvaluationSchema", () => {
  it("accepts a null grade with typed answer snapshots, refuses a 301-char note and unknown keys", () => {
    const parsed = evaluationRequestItemEvaluationSchema.parse({
      grade: null,
      aspectAnswers: [
        { aspect: "Collaboration", type: "text", answer: "Moves discussion forward" },
      ],
      note: "a".repeat(300),
      evaluatedAt: "2026-01-10T00:00:00.000Z",
    });
    expect(parsed.aspectAnswers).toEqual([
      { aspect: "Collaboration", type: "text", answer: "Moves discussion forward" },
    ]);
    expect(
      evaluationRequestItemEvaluationSchema.safeParse({
        grade: "A",
        aspectAnswers: [],
        note: "a".repeat(301),
        evaluatedAt: "2026-01-10T00:00:00.000Z",
      }).success,
    ).toBe(false);
    expect(
      evaluationRequestItemEvaluationSchema.safeParse({
        grade: "A",
        aspectAnswers: [],
        note: "",
        evaluatedAt: "2026-01-10T00:00:00.000Z",
        extra: 1,
      }).success,
    ).toBe(false);
  });

  it("an evaluated item's answer stays bounded, and the origin is a closed set", () => {
    expect(evaluationRequestOriginSchema.parse("interview")).toBe("interview");
    // An aspect snapshot is bounded like the form's aspect (61 chars refuse).
    expect(
      evaluationRequestItemEvaluationSchema.safeParse({
        grade: null,
        aspectAnswers: [{ aspect: "a".repeat(61), type: "text", answer: "Answer" }],
        note: "",
        evaluatedAt: "2026-01-10T00:00:00.000Z",
      }).success,
    ).toBe(false);
    expect(evaluationRequestOriginSchema.safeParse("cron").success).toBe(false);
  });
});

describe("evaluationAspectAnswerSchema (AC1): each type's own answer shape, no fabricated blanks", () => {
  const cases = {
    choice: { aspect: "Screening impression", type: "choice", answer: "Want to meet" },
    multi: {
      aspect: "Points to check",
      type: "multi",
      answer: ["Depth of experience", "Conditions"],
    },
    text: { aspect: "Free text", type: "text", answer: "Extensive SRE experience" },
  } as const;

  it("accepts each arm and refuses cross-arm answer shapes (strict per arm)", () => {
    for (const value of Object.values(cases)) {
      expect(evaluationAspectAnswerSchema.parse(value)).toEqual(value);
    }
    // A choice answer must be ONE string, a multi answer an ARRAY.
    expect(
      evaluationAspectAnswerSchema.safeParse({ ...cases.choice, answer: ["Want to meet"] }).success,
    ).toBe(false);
    expect(
      evaluationAspectAnswerSchema.safeParse({ ...cases.multi, answer: "Depth of experience" })
        .success,
    ).toBe(false);
    // Unknown keys refuse on every arm.
    expect(evaluationAspectAnswerSchema.safeParse({ ...cases.text, grade: "S" }).success).toBe(
      false,
    );
  });

  it("refuses fabricated blanks: empty strings, empty arrays, whitespace-only text", () => {
    expect(evaluationAspectAnswerSchema.safeParse({ ...cases.choice, answer: "" }).success).toBe(
      false,
    );
    expect(evaluationAspectAnswerSchema.safeParse({ ...cases.multi, answer: [] }).success).toBe(
      false,
    );
    expect(evaluationAspectAnswerSchema.safeParse({ ...cases.text, answer: "" }).success).toBe(
      false,
    );
    expect(evaluationAspectAnswerSchema.safeParse({ ...cases.text, answer: "   " }).success).toBe(
      false,
    );
  });

  it("holds the caps: option text ≤ 30, ≤ 5 picks with no duplicates, text ≤ 300", () => {
    expect(
      evaluationAspectAnswerSchema.safeParse({ ...cases.choice, answer: "a".repeat(31) }).success,
    ).toBe(false);
    expect(
      evaluationAspectAnswerSchema.safeParse({
        ...cases.multi,
        answer: ["One", "Two", "Three", "Four", "Five", "Six"],
      }).success,
    ).toBe(false);
    expect(
      evaluationAspectAnswerSchema.safeParse({ ...cases.multi, answer: ["Same", "Same"] }).success,
    ).toBe(false);
    expect(
      evaluationAspectAnswerSchema.parse({
        ...cases.text,
        answer: "€".repeat(EVALUATION_TEXT_ANSWER_MAX_LENGTH),
      }).answer,
    ).toHaveLength(EVALUATION_TEXT_ANSWER_MAX_LENGTH);
    expect(
      evaluationAspectAnswerSchema.safeParse({
        ...cases.text,
        answer: "a".repeat(EVALUATION_TEXT_ANSWER_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it("the wire input mirrors the arms without the aspect text and admits null (= unanswered)", () => {
    expect(
      evaluationAspectAnswerInputSchema.parse({ type: "choice", answer: "Want to meet" }),
    ).toEqual({ type: "choice", answer: "Want to meet" });
    expect(evaluationAspectAnswerInputSchema.parse(null)).toBeNull();
    // The aspect text NEVER rides the wire — an entry carrying one refuses.
    expect(
      evaluationAspectAnswerInputSchema.safeParse({
        aspect: "Screening impression",
        type: "choice",
        answer: "Want to meet",
      }).success,
    ).toBe(false);
    expect(evaluationAspectAnswerInputSchema.safeParse({ type: "text", answer: "" }).success).toBe(
      false,
    );
  });
});

describe("evaluationAspectLabelsSchema: the names answers travel with stay inside the form's own bounds", () => {
  const accepts = (labels: string[]) => evaluationAspectLabelsSchema.safeParse(labels).success;

  it("takes up to 10 distinct names of up to 60 chars, and none", () => {
    expect(accepts([])).toBe(true);
    expect(accepts(Array.from({ length: 10 }, (_, index) => `${"€".repeat(59)}${index}`))).toBe(
      true,
    );
  });

  it("refuses an empty name, a 61-char name, an eleventh name, and a repeated name", () => {
    expect(accepts([""])).toBe(false);
    expect(accepts(["a".repeat(61)])).toBe(false);
    expect(accepts(Array.from({ length: 11 }, (_, index) => `Criterion ${index}`))).toBe(false);
    expect(accepts(["Concerns", "Concerns"])).toBe(false);
  });
});

describe("the seat on the three read contracts (ADR-0229)", () => {
  /** One complete request as the db readers surface it, on a job seat. */
  const request = () => ({
    id: randomUUID(),
    jobId: randomUUID(),
    agreementId: null,
    requesterPersonId: null,
    evaluatorPersonId: randomUUID(),
    origin: "interview" as const,
    interviewSlotId: randomUUID(),
    status: "open" as const,
    createdAt: "2026-07-01T00:00:00.000Z",
    canceledAt: null,
    items: [{ personId: randomUUID(), evaluated: false, evaluation: null }],
  });
  /** The same request as a list-page row: counts instead of the per-item flags. */
  const pageEntry = () => {
    const { items: _items, ...columns } = request();
    return { ...columns, itemCount: 1, evaluatedCount: 0 };
  };

  it("both accept a job seat and an agreement seat — jobId nullable, agreementId beside it", () => {
    const onAgreement = { jobId: null, agreementId: randomUUID() };
    expect(evaluationRequestSchema.safeParse(request()).success).toBe(true);
    expect(evaluationRequestSchema.safeParse({ ...request(), ...onAgreement }).success).toBe(true);
    expect(evaluationRequestPageEntrySchema.safeParse(pageEntry()).success).toBe(true);
    expect(
      evaluationRequestPageEntrySchema.safeParse({ ...pageEntry(), ...onAgreement }).success,
    ).toBe(true);
  });

  it("both are strict on the seat: a missing agreementId and an unknown key refuse", () => {
    const { agreementId: _agreementId, ...requestWithoutSeat } = request();
    const { agreementId: _entrySeat, ...entryWithoutSeat } = pageEntry();
    expect(evaluationRequestSchema.safeParse(requestWithoutSeat).success).toBe(false);
    expect(evaluationRequestPageEntrySchema.safeParse(entryWithoutSeat).success).toBe(false);
    expect(evaluationRequestSchema.safeParse({ ...request(), jobTitle: "x" }).success).toBe(false);
    expect(
      evaluationRequestPageEntrySchema.safeParse({ ...pageEntry(), jobTitle: "x" }).success,
    ).toBe(false);
  });

  /** One rollup row as the room's read surfaces it, on a job seat. */
  const rollupRow = () => ({
    requestId: randomUUID(),
    jobId: randomUUID(),
    agreementId: null,
    evaluatorPersonId: randomUUID(),
    origin: "interview" as const,
    interviewSlotId: randomUUID(),
    evaluatedAt: "2026-07-02T00:00:00.000Z",
    evaluation: {
      grade: "A" as const,
      aspectAnswers: [],
      note: "",
      evaluatedAt: "2026-07-02T00:00:00.000Z",
    },
  });

  it("the rollup row accepts a job seat and an agreement seat — jobId nullable, agreementId beside it", () => {
    expect(personItemEvaluationSchema.safeParse(rollupRow()).success).toBe(true);
    expect(
      personItemEvaluationSchema.safeParse({
        ...rollupRow(),
        jobId: null,
        agreementId: randomUUID(),
      }).success,
    ).toBe(true);
  });

  it("the rollup row is strict on the seat: a missing agreementId and an unknown key refuse", () => {
    const { agreementId: _agreementId, ...rowWithoutSeat } = rollupRow();
    expect(personItemEvaluationSchema.safeParse(rowWithoutSeat).success).toBe(false);
    expect(personItemEvaluationSchema.safeParse({ ...rollupRow(), jobTitle: "x" }).success).toBe(
      false,
    );
  });
});
