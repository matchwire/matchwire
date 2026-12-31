import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  FIT_JUDGMENT_VERDICTS,
  type FitEvidence,
  type FitJudgmentVerdict,
  foldFitReading,
  JOB_CRITERIA_MAX,
  type JobBriefCriteriaPayload,
  jobBriefCriteriaPayloadSchema,
  type JobFitReportPayload,
  jobFitReportPayloadSchema,
  fitJudgmentSchema,
  jobCriterionSchema,
  seatFitJudgments,
} from "./job-fit";

const criterion = (id: string, kind: "meet" | "decline" = "meet") => ({
  id,
  kind,
  text: `Criterion ${id}`,
});

const evidence = { text: "One sentence of evidence." };

describe("jobCriterionSchema / jobBriefCriteriaPayloadSchema", () => {
  it("accepts ≤8 criteria with unique ids and both kinds", () => {
    const payload = jobBriefCriteriaPayloadSchema.parse({
      criteria: [criterion("meet-1"), criterion("decline-1", "decline")],
    });
    expect(payload.criteria).toHaveLength(2);
  });

  it("rejects a 9th criterion (Q5 cap), duplicate ids, and over-long text", () => {
    const nine = Array.from({ length: JOB_CRITERIA_MAX + 1 }, (_, i) => criterion(`meet-${i}`));
    expect(jobBriefCriteriaPayloadSchema.safeParse({ criteria: nine }).success).toBe(false);
    expect(
      jobBriefCriteriaPayloadSchema.safeParse({
        criteria: [criterion("dup"), criterion("dup")],
      }).success,
    ).toBe(false);
    expect(
      jobCriterionSchema.safeParse({ id: "meet-1", kind: "meet", text: "a".repeat(201) }).success,
    ).toBe(false);
  });

  it("rejects unknown keys — a score can never ride in (strictObject)", () => {
    expect(
      jobBriefCriteriaPayloadSchema.safeParse({
        criteria: [criterion("meet-1")],
        score: 0.9,
      }).success,
    ).toBe(false);
  });
});

describe("fitJudgmentSchema — evidence seating rule", () => {
  it("supports/against REQUIRE evidence; unknown is valid without", () => {
    expect(
      fitJudgmentSchema.safeParse({ criterionId: "meet-1", verdict: "supports", evidence: null })
        .success,
    ).toBe(false);
    expect(
      fitJudgmentSchema.safeParse({ criterionId: "meet-1", verdict: "against", evidence: null })
        .success,
    ).toBe(false);
    expect(
      fitJudgmentSchema.safeParse({ criterionId: "meet-1", verdict: "unknown", evidence: null })
        .success,
    ).toBe(true);
    expect(
      fitJudgmentSchema.safeParse({ criterionId: "meet-1", verdict: "supports", evidence }).success,
    ).toBe(true);
  });

  it("evidence text is one bounded sentence (≤200)", () => {
    expect(
      fitJudgmentSchema.safeParse({
        criterionId: "meet-1",
        verdict: "supports",
        evidence: { ...evidence, text: "a".repeat(201) },
      }).success,
    ).toBe(false);
  });
});

describe("jobFitReportPayloadSchema", () => {
  const judgment = { criterionId: "meet-1", verdict: "supports", evidence } as const;

  it("stores versions + judgments + reading; zero judgments is not a payload", () => {
    const payload = jobFitReportPayloadSchema.parse({
      briefVersion: 2,
      profileVersion: null,
      judgments: [judgment],
      reading: "positive",
    });
    expect(payload.profileVersion).toBeNull();
    expect(
      jobFitReportPayloadSchema.safeParse({
        briefVersion: 1,
        profileVersion: 1,
        judgments: [],
        reading: "even",
      }).success,
    ).toBe(false);
  });

  it("disclosureLevel: absent reads as full (rows written before raw document review); only the two judged stages parse", () => {
    const legacy = jobFitReportPayloadSchema.parse({
      briefVersion: 1,
      profileVersion: null,
      judgments: [judgment],
      reading: "positive",
    });
    expect(legacy.disclosureLevel).toBe("full");
    expect(
      jobFitReportPayloadSchema.parse({
        briefVersion: 1,
        profileVersion: null,
        disclosureLevel: "anonymous",
        judgments: [judgment],
        reading: "positive",
      }).disclosureLevel,
    ).toBe("anonymous");
    for (const level of ["none", "", "FULL", null]) {
      expect(
        jobFitReportPayloadSchema.safeParse({
          briefVersion: 1,
          profileVersion: null,
          disclosureLevel: level,
          judgments: [judgment],
          reading: "positive",
        }).success,
      ).toBe(false);
    }
  });

  it("no score-typed field exists — key set is closed and a score key rejects", () => {
    expectTypeOf<keyof JobFitReportPayload>().toEqualTypeOf<
      "briefVersion" | "profileVersion" | "disclosureLevel" | "judgments" | "reading"
    >();
    expectTypeOf<keyof JobBriefCriteriaPayload>().toEqualTypeOf<"criteria">();
    expectTypeOf<keyof FitEvidence>().toEqualTypeOf<"text">();
    expect(
      jobFitReportPayloadSchema.safeParse({
        briefVersion: 1,
        profileVersion: null,
        judgments: [judgment],
        reading: "positive",
        score: 0.42,
      }).success,
    ).toBe(false);
  });
});

describe("foldFitReading yields weak exactly for opposition, even for unknowns alone and no report without judgments (R5)", () => {
  const verdictArb = fc.constantFrom<FitJudgmentVerdict>(...FIT_JUDGMENT_VERDICTS);
  const judgmentsArb = fc.array(
    verdictArb.map((verdict) => ({ verdict })),
    { maxLength: 12 },
  );

  it("whole-behavior property over arbitrary judgment lists (fixed seed)", () => {
    fc.assert(
      fc.property(judgmentsArb, (judgments) => {
        const reading = foldFitReading(judgments);
        if (judgments.length === 0) {
          expect(reading).toBeNull();
          return;
        }
        const hasAgainst = judgments.some((judgment) => judgment.verdict === "against");
        const hasUnknown = judgments.some((judgment) => judgment.verdict === "unknown");
        // weak ⇔ ∃against — an unknown can never fold to a mismatch.
        expect(reading === "weak").toBe(hasAgainst);
        if (!hasAgainst) expect(reading).toBe(hasUnknown ? "even" : "positive");
      }),
      { seed: 20260895, numRuns: 300 },
    );
  });
});

describe("seatFitJudgments evidence assignment", () => {
  const criteria = [
    { id: "meet-1", kind: "meet" as const, text: "Can explain design decisions" },
    { id: "decline-1", kind: "decline" as const, text: "Seeking management only" },
  ];
  const materials = [
    { kind: "profile" as const, ref: "profile:summary", text: "Seven years in SRE work." },
    { kind: "profile" as const, ref: "profile:work[0]", text: "Infrastructure team lead." },
  ];
  const candidate = (
    over: Partial<{
      criterionId: string;
      verdict: string;
      sourceKind: string;
      sourceRef: string;
      text: string;
    }>,
  ) => ({
    criterionId: "meet-1",
    verdict: "supports",
    sourceKind: "profile",
    sourceRef: "profile:summary",
    text: "Seven years in SRE listed.",
    ...over,
  });

  it("accepts supplied evidence refs and fills skipped criteria with unknown without evidence", () => {
    const seated = seatFitJudgments([candidate({})], criteria, materials);
    expect(seated.dropped).toBe(0);
    expect(seated.judgments).toEqual([
      {
        criterionId: "meet-1",
        verdict: "supports",
        evidence: { text: "Seven years in SRE listed." },
      },
      { criterionId: "decline-1", verdict: "unknown", evidence: null },
    ]);
  });

  it("counts unsupplied evidence as dropped and downgrades the verdict to unknown", () => {
    const seated = seatFitJudgments(
      [candidate({ sourceRef: "profile:work[9]" })],
      criteria,
      materials,
    );
    expect(seated.dropped).toBe(1);
    expect(seated.judgments[0]).toEqual({
      criterionId: "meet-1",
      verdict: "unknown",
      evidence: null,
    });
  });

  it("downgrades unsupported positive and negative judgments to unknown and counts the dropped claim", () => {
    for (const verdict of ["supports", "against"]) {
      const seated = seatFitJudgments(
        [candidate({ verdict, sourceKind: "", sourceRef: "", text: "" })],
        criteria,
        materials,
      );
      expect(seated.dropped, verdict).toBe(1);
      expect(seated.judgments[0]).toEqual({
        criterionId: "meet-1",
        verdict: "unknown",
        evidence: null,
      });
    }
  });

  it("accepts unknown without evidence or drops", () => {
    const seated = seatFitJudgments(
      [candidate({ verdict: "unknown", sourceKind: "", sourceRef: "", text: "" })],
      criteria,
      materials,
    );
    expect(seated.dropped).toBe(0);
    expect(seated.judgments[0]).toEqual({
      criterionId: "meet-1",
      verdict: "unknown",
      evidence: null,
    });
  });

  it("counts unknown criteria, duplicate IDs and invalid verdicts as dropped without retaining text", () => {
    const seated = seatFitJudgments(
      [
        candidate({ criterionId: "ghost-9" }),
        candidate({}),
        candidate({ verdict: "maybe" }),
        candidate({ criterionId: "decline-1", verdict: "definitely" }),
      ],
      criteria,
      materials,
    );
    // ghost-9 → drop; duplicate meet-1 (3rd) → drop; decline-1 bad verdict →
    // assertion drop + seated-evidence drop.
    expect(seated.dropped).toBe(4);
    expect(seated.judgments).toEqual([
      {
        criterionId: "meet-1",
        verdict: "supports",
        evidence: { text: "Seven years in SRE listed." },
      },
      { criterionId: "decline-1", verdict: "unknown", evidence: null },
    ]);
  });

  it("rejects evidence borrowed from another source kind", () => {
    const seated = seatFitJudgments(
      [candidate({ sourceKind: "posting", sourceRef: "profile:summary" })],
      criteria,
      materials,
    );
    expect(seated.dropped).toBe(1);
    expect(seated.judgments[0]?.verdict).toBe("unknown");
  });
});
