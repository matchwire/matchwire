import { describe, expect, it } from "vitest";
import { decisionKey } from "./decision-key";

describe("decisionKey", () => {
  it("keys a match card by its row, so a reopened pair (same job, new row) is a new card", () => {
    const job = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9";
    const answered = decisionKey({
      kind: "match",
      ref: job,
      cardId: "aaaaaaaa-0000-4000-8000-000000000001",
    });
    const reopened = decisionKey({
      kind: "match",
      ref: job,
      cardId: "aaaaaaaa-0000-4000-8000-000000000002",
    });
    expect(answered).toBe("match:aaaaaaaa-0000-4000-8000-000000000001");
    expect(reopened).not.toBe(answered);
  });

  it("keys a matched candidate by its pair, so the candidate's interest (a new ref) keeps the same card", () => {
    const job = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9";
    const person = "bbbbbbbb-0000-4000-8000-000000000001";
    const open = decisionKey({
      kind: "matched",
      ref: "aaaaaaaa-0000-4000-8000-000000000001",
      jobId: job,
      subject: { personId: person },
    });
    const answered = decisionKey({
      kind: "matched",
      ref: "cccccccc-0000-4000-8000-000000000002",
      jobId: job,
      subject: { personId: person },
    });
    expect(open).toBe(`matched:${job}:${person}`);
    expect(answered).toBe(open);
  });

  it("keys every other kind by kind:ref", () => {
    expect(decisionKey({ kind: "slot", ref: "cand-1" })).toBe("slot:cand-1");
    expect(decisionKey({ kind: "match", ref: "job-1" })).toBe("match:job-1");
  });
});
