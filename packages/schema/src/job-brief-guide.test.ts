import { describe, expect, it } from "vitest";
import { briefGuideResultSchema, JOB_BRIEF_GUIDE_POINTS } from "./job-brief-guide";

/**
 * The guide contract: exactly five fixed points, each once, notes bounded and
 * grounded (length only — grounding is the prompt's duty), output normalized
 * to display order.
 */

const point = (name: (typeof JOB_BRIEF_GUIDE_POINTS)[number], status = "ok" as const) => ({
  point: name,
  status,
  note: `Verdict for ${name}`,
});

const complete = { points: JOB_BRIEF_GUIDE_POINTS.map((name) => point(name)) };

describe("briefGuideResultSchema", () => {
  it("accepts the five fixed points and normalizes them to display order", () => {
    const shuffled = { points: [...complete.points].reverse() };
    const parsed = briefGuideResultSchema.parse(shuffled);
    expect(parsed.points.map((entry) => entry.point)).toEqual([...JOB_BRIEF_GUIDE_POINTS]);
  });

  it("rejects a missing, duplicated, or unknown point", () => {
    expect(briefGuideResultSchema.safeParse({ points: complete.points.slice(0, 4) }).success).toBe(
      false,
    );
    expect(
      briefGuideResultSchema.safeParse({
        points: [...complete.points.slice(0, 4), point("meetConcrete")],
      }).success,
    ).toBe(false);
    expect(
      briefGuideResultSchema.safeParse({
        points: [
          ...complete.points.slice(0, 4),
          { point: "conversationReady", status: "ok", note: "x" },
        ],
      }).success,
    ).toBe(false);
  });

  it("bounds notes at 200 chars, trims, and refuses blank or extra keys", () => {
    const withNote = (note: string) => ({
      points: [{ ...complete.points[0], note }, ...complete.points.slice(1)],
    });
    expect(
      briefGuideResultSchema.parse(withNote(`  Specific reason to meet  `)).points[0]?.note,
    ).toBe("Specific reason to meet");
    expect(briefGuideResultSchema.safeParse(withNote("a".repeat(201))).success).toBe(false);
    expect(briefGuideResultSchema.safeParse(withNote("   ")).success).toBe(false);
    expect(briefGuideResultSchema.safeParse({ points: complete.points, extra: true }).success).toBe(
      false,
    );
  });

  it("accepts the three statuses and nothing else", () => {
    for (const status of ["ok", "attention", "unknown"] as const) {
      expect(
        briefGuideResultSchema.safeParse({
          points: [{ ...complete.points[0], status }, ...complete.points.slice(1)],
        }).success,
      ).toBe(true);
    }
    expect(
      briefGuideResultSchema.safeParse({
        points: [{ ...complete.points[0], status: "blocked" }, ...complete.points.slice(1)],
      }).success,
    ).toBe(false);
  });
});
