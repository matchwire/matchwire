import { JOB_CRITERIA_MAX } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  fitJudgmentsExtractionSchema,
  judgeJobFit,
  renderFitCriteria,
  renderFitMaterials,
} from "./judge-job-fit";

const criteria = [
  { id: "meet-1", kind: "meet" as const, text: "Can explain design choices in their own words" },
  { id: "decline-1", kind: "decline" as const, text: "Wants a management-only role" },
];
const materials = [
  {
    kind: "profile" as const,
    ref: "profile:summary",
    text: "Seven years as an SRE leading infrastructure design.",
  },
];

describe("judgeJobFit evaluation boundary", () => {
  it("routes every path through seating: unsupplied refs drop and downgrade", async () => {
    const seated = await judgeJobFit(
      { criteria, materials, locale: "ja" },
      {
        extract: async () => ({
          judgments: [
            {
              criterionId: "meet-1",
              verdict: "supports",
              sourceKind: "profile",
              sourceRef: "profile:summary",
              text: "Mentions leading infrastructure design.",
            },
            {
              criterionId: "decline-1",
              verdict: "against",
              sourceKind: "profile",
              sourceRef: "profile:work[7]",
              text: "Cites a nonexistent reference.",
            },
          ],
        }),
      },
    );
    expect(seated).toEqual({
      judgments: [
        {
          criterionId: "meet-1",
          verdict: "supports",
          evidence: { text: "Mentions leading infrastructure design." },
        },
        { criterionId: "decline-1", verdict: "unknown", evidence: null },
      ],
      dropped: 1,
    });
  });

  it("failure bands return null — nothing storable, tomorrow retries", async () => {
    await expect(
      judgeJobFit(
        { criteria, materials, locale: "ja" },
        {
          extract: async () => {
            throw new Error("LLM down");
          },
        },
      ),
    ).resolves.toBeNull();
    // Zero criteria is not a judgment call at all.
    await expect(
      judgeJobFit(
        { criteria: [], materials, locale: "ja" },
        { extract: async () => ({ judgments: [] }) },
      ),
    ).resolves.toBeNull();
  });

  it("caps judgments at JOB_CRITERIA_MAX — the ceiling deriveJobCriteria already enforces upstream", () => {
    const judgment = (i: number) => ({
      criterionId: `meet-${i}`,
      verdict: "unknown" as const,
      sourceKind: "",
      sourceRef: "",
      text: "",
    });
    const atMax = { judgments: Array.from({ length: JOB_CRITERIA_MAX }, (_, i) => judgment(i)) };
    expect(fitJudgmentsExtractionSchema.safeParse(atMax).success).toBe(true);
    const overMax = {
      judgments: Array.from({ length: JOB_CRITERIA_MAX + 1 }, (_, i) => judgment(i)),
    };
    // An over-limit array fails `generateObject` validation in the default
    // extract and lands on the existing null failure band (nothing stored,
    // tomorrow retries).
    expect(fitJudgmentsExtractionSchema.safeParse(overMax).success).toBe(false);
  });

  it("renderers project the exact ids and refs the seating checks", () => {
    expect(renderFitCriteria(criteria)).toBe(
      "- [meet] meet-1: Can explain design choices in their own words\n- [decline] decline-1: Wants a management-only role",
    );
    expect(renderFitMaterials(materials)).toBe(
      "- [profile] profile:summary: Seven years as an SRE leading infrastructure design.",
    );
  });
});
