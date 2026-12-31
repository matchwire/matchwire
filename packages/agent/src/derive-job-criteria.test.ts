import { describe, expect, it } from "vitest";
import { deriveJobCriteria } from "./derive-job-criteria";

const input = {
  meetCriteria:
    "Meet candidates who explain design decisions in their own words. At least three years of SRE experience.",
  declineCriteria: "Decline candidates seeking management only",
  locale: "ja",
};

describe("deriveJobCriteria extraction boundary", () => {
  it("assigns deterministic per-kind ids and returns a parseable payload", async () => {
    const payload = await deriveJobCriteria(input, {
      extract: async () => ({
        criteria: [
          { kind: "meet", text: "Can explain design decisions in their own words" },
          { kind: "meet", text: "At least three years of SRE experience" },
          { kind: "decline", text: "Seeking management only" },
        ],
      }),
    });
    expect(payload).toEqual({
      criteria: [
        { id: "meet-1", kind: "meet", text: "Can explain design decisions in their own words" },
        { id: "meet-2", kind: "meet", text: "At least three years of SRE experience" },
        { id: "decline-1", kind: "decline", text: "Seeking management only" },
      ],
      dropped: 0,
    });
  });

  it("bounds mechanically: blanks and over-long sentences drop with a count, cap is 8", async () => {
    const long = "a".repeat(201);
    const many = Array.from({ length: 10 }, (_, i) => ({
      kind: "meet" as const,
      text: `Criteria ${i}`,
    }));
    const payload = await deriveJobCriteria(input, {
      extract: async () => ({
        criteria: [{ kind: "meet", text: "   " }, { kind: "decline", text: long }, ...many],
      }),
    });
    expect(payload?.criteria).toHaveLength(8);
    // 2 malformed + 2 past the cap.
    expect(payload?.dropped).toBe(4);
    expect(payload?.criteria.every((criterion) => criterion.text.length <= 200)).toBe(true);
  });

  it("failure bands return null (never a fabricated empty derivation)", async () => {
    await expect(
      deriveJobCriteria(input, {
        extract: async () => {
          throw new Error("LLM down");
        },
      }),
    ).resolves.toBeNull();
    await expect(
      deriveJobCriteria(input, { extract: async () => ({ criteria: [] }) }),
    ).resolves.toBeNull();
    await expect(
      deriveJobCriteria(input, {
        extract: async () => ({ criteria: [{ kind: "meet", text: "  " }] }),
      }),
    ).resolves.toBeNull();
  });
});
