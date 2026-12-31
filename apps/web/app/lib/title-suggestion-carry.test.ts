import { describe, expect, it } from "vitest";
import { createTitleSuggestionCarry } from "./title-suggestion-carry";

const JOB = "55555555-5555-4555-8555-555555555555";
const OTHER_JOB = "66666666-6666-4666-8666-666666666666";
const ANSWER = {
  title: "Accounting staff",
  hits: [{ id: "5a0b7d3e-1c2f-4a6b-8d9e-0f1a2b3c4d5e", name: "Accounting", exact: true }],
};

describe("the brief page's carry for the title's occupation suggestions", () => {
  it("hands the answer back only for the posting, the language and the exact title it was read for", () => {
    const carry = createTitleSuggestionCarry();
    carry.keep({ jobId: JOB, locale: "ja" }, ANSWER);
    const lock = { jobId: JOB, locale: "ja", title: "Accounting staff" };
    expect(carry.held(lock)).toBe(ANSWER);
    expect(carry.held({ ...lock, jobId: OTHER_JOB })).toBeUndefined();
    expect(carry.held({ ...lock, locale: "en" })).toBeUndefined();
    expect(carry.held({ ...lock, title: "Accounting staff 2" })).toBeUndefined();
    expect(carry.held({ ...lock, title: "Accounting" })).toBeUndefined();
  });

  it("holds one answer: the next read replaces it, and a read that failed leaves nothing", () => {
    const carry = createTitleSuggestionCarry();
    carry.keep({ jobId: JOB, locale: "ja" }, ANSWER);
    carry.keep({ jobId: OTHER_JOB, locale: "ja" }, ANSWER);
    expect(carry.held({ jobId: JOB, locale: "ja", title: ANSWER.title })).toBeUndefined();
    expect(carry.held({ jobId: OTHER_JOB, locale: "ja", title: ANSWER.title })).toBe(ANSWER);
    carry.keep({ jobId: OTHER_JOB, locale: "ja" }, undefined);
    expect(carry.held({ jobId: OTHER_JOB, locale: "ja", title: ANSWER.title })).toBeUndefined();
  });

  it("is the page's own: two carries share nothing", () => {
    const one = createTitleSuggestionCarry();
    const other = createTitleSuggestionCarry();
    one.keep({ jobId: JOB, locale: "ja" }, ANSWER);
    expect(other.held({ jobId: JOB, locale: "ja", title: ANSWER.title })).toBeUndefined();
  });
});
