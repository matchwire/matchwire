import { describe, expect, it } from "vitest";
import {
  type CandidateSuggestion,
  candidateSuggestionSchema,
  SUGGESTION_ANSWER_KINDS,
  SUGGESTION_DISMISSAL_KINDS,
  SUGGESTION_RULE_KEYS,
} from "./candidate-suggestion";
import * as schema from "./index";

const JOB_ID = "33333333-3333-4333-8333-333333333333";
const THREAD_ID = "22222222-2222-4222-8222-222222222222";

const postingSourced = (): CandidateSuggestion => ({
  ruleKey: "desired_salary_empty",
  target: { sectionId: "desiredSalary" },
  factName: null,
  sourceEvent: {
    occurredAt: new Date("2026-07-05T09:00:00Z"),
    jobId: JOB_ID,
    threadId: null,
    count: 2,
  },
  sourceRef: "desiredSalary",
});

const chatSourced = (): CandidateSuggestion => ({
  ...postingSourced(),
  ruleKey: "question_unanswered",
  sourceEvent: { ...postingSourced().sourceEvent, jobId: null, threadId: THREAD_ID },
});

/** The refusal messages of a parse, or `[]` when it succeeds. */
const refusals = (value: unknown): string[] => {
  const parsed = candidateSuggestionSchema.safeParse(value);
  return parsed.success
    ? []
    : parsed.error.issues.map((issue) => `${issue.code}: ${issue.message}`);
};

describe("candidateSuggestionSchema — a fact's source is a posting or a chat, never both", () => {
  it("parses a posting-sourced fact (a job, no chat) and a chat-sourced fact (a chat, no job) under the SAME key", () => {
    expect(candidateSuggestionSchema.parse(postingSourced())).toEqual(postingSourced());
    expect(candidateSuggestionSchema.parse(chatSourced())).toEqual(chatSourced());
  });

  it("refuses question_unanswered with a job or without a chat", () => {
    const withJob = {
      ...chatSourced(),
      sourceEvent: { ...chatSourced().sourceEvent, jobId: JOB_ID },
    };
    const withoutChat = {
      ...chatSourced(),
      sourceEvent: { ...chatSourced().sourceEvent, threadId: null },
    };
    expect(refusals(withJob)).toEqual([
      "custom: sourceEvent.jobId is null exactly for question_unanswered",
    ]);
    expect(refusals(withoutChat)).toEqual([
      "custom: sourceEvent.threadId is non-null exactly for question_unanswered",
    ]);
  });

  it("refuses a posting-sourced fact without a job or with a chat", () => {
    const withoutJob = {
      ...postingSourced(),
      sourceEvent: { ...postingSourced().sourceEvent, jobId: null },
    };
    const withChat = {
      ...postingSourced(),
      sourceEvent: { ...postingSourced().sourceEvent, threadId: THREAD_ID },
    };
    expect(refusals(withoutJob)).toEqual([
      "custom: sourceEvent.jobId is null exactly for question_unanswered",
    ]);
    expect(refusals(withChat)).toEqual([
      "custom: sourceEvent.threadId is non-null exactly for question_unanswered",
    ]);
  });

  it("keeps factName for the proficiency fact alone", () => {
    expect(refusals({ ...postingSourced(), factName: "Go" })).toEqual([
      "custom: factName is non-null exactly for skill_proficiency_missing",
    ]);
    expect(
      candidateSuggestionSchema.safeParse({
        ...postingSourced(),
        ruleKey: "skill_proficiency_missing",
        target: { sectionId: "proficiency" },
        factName: "Go",
        sourceRef: "proficiency:go",
      }).success,
    ).toBe(true);
  });
});

describe("priority and no cap", () => {
  it("the vocabulary is exactly the seven facts, in priority order, with no source-kind vocabulary beside it", () => {
    expect(SUGGESTION_RULE_KEYS).toEqual([
      "skills_empty",
      "desired_salary_empty",
      "skill_proficiency_missing",
      "languages_empty",
      "education_empty",
      "certificates_empty",
      "question_unanswered",
    ]);
    // A limit on reference length must never cap the number of suggestions.
    expect(
      Object.keys(schema)
        .filter((name) => /suggestion|card/i.test(name) && /max|cap|limit|ceiling/i.test(name))
        .sort(),
    ).toEqual(["SUGGESTION_SOURCE_REF_MAX_LENGTH"]);
    // Only the coordinator can record a write.
    expect(SUGGESTION_DISMISSAL_KINDS).toEqual(["none", "later", "written"]);
    expect(SUGGESTION_ANSWER_KINDS).toEqual(["none", "later"]);
    // The source's kind is what the ruleKey says; no second vocabulary is exported for it, under
    // the retired spelling or a respelling (any casing, with or without the "event" segment).
    expect(Object.keys(schema).filter((name) => /suggestion.*source.*kind/i.test(name))).toEqual(
      [],
    );
  });
});
