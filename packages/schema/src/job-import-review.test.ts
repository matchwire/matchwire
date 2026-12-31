import { describe, expect, it } from "vitest";
import type { JobImportSourceInput } from "./employer-import";
import { computeJobImportReview, type JobImportReviewCurrent } from "./job-import-review";

/**
 * The four-quadrant fold: empty fields grow public facts / brief materials,
 * non-empty posting fields with substantively different candidates grow
 * conflicts, substantive equals fold silently, the first visible entry claims
 * its key until resolved, and `question:` entries remain unresolved.
 */

const emptyCurrent: JobImportReviewCurrent = {
  posting: { description: "", skillsRequired: [], skillsPreferred: [] },
  brief: null,
};

let sourceSeq = 0;
function source(fragment: JobImportSourceInput["fragment"]): JobImportSourceInput {
  sourceSeq += 1;
  return {
    sourceId: `00000000-0000-4000-8000-00000000000${String(sourceSeq % 10)}`,
    label: `source-${String(sourceSeq)}`,
    fragment,
  };
}

describe("computeJobImportReview public facts and decision inputs", () => {
  it("empty posting fields grow public facts; empty brief fields grow fill materials", () => {
    const review = computeJobImportReview(emptyCurrent, [
      source({
        description: "### Business and product\nWe simplify month-end closing.",
        skillsRequired: ["Monthly close"],
        meetCriteria: "Always meet applicants who handled monthly closing independently",
        openQuestions: ["How often can I work remotely?"],
      }),
    ]);
    expect(review.publicFacts.map((entry) => entry.entryKey)).toEqual([
      "description",
      "skills:required",
    ]);
    expect(review.briefMaterials).toMatchObject([
      {
        entryKey: "brief:meetCriteria",
        mode: "fill",
        value: "Always meet applicants who handled monthly closing independently",
      },
    ]);
    expect(review.openQuestions).toMatchObject([
      {
        entryKey: "question:how often can i work remotely?",
        text: "How often can I work remotely?",
      },
    ]);
    expect(review.conflicts).toEqual([]);
    expect(review.summary).toEqual({
      publicFacts: 2,
      briefMaterials: 1,
      openQuestions: 1,
      conflicts: 0,
    });
  });

  it("a filled brief field turns the candidate into an append material, never a conflict", () => {
    const review = computeJobImportReview(
      { ...emptyCurrent, brief: { ...briefOf("Existing meeting criteria"), talkingPoints: null } },
      [
        source({
          meetCriteria: "Additional meeting criteria",
          talkingPoints: "Relevant achievement",
        }),
      ],
    );
    expect(review.briefMaterials).toMatchObject([
      { field: "meetCriteria", mode: "append" },
      { field: "talkingPoints", mode: "fill" },
    ]);
    expect(review.conflicts).toEqual([]);
  });
});

function briefOf(meetCriteria: string | null): NonNullable<JobImportReviewCurrent["brief"]> {
  return { meetCriteria, declineCriteria: null, salaryLatitude: null, talkingPoints: null };
}

describe("computeJobImportReview conflicting candidates and equivalent values", () => {
  it("a non-empty posting field with a substantively different candidate is a conflict", () => {
    const review = computeJobImportReview(
      {
        posting: {
          description: "Current explanation",
          skillsRequired: ["Accounting"],
          skillsPreferred: [],
        },
        brief: null,
      },
      [source({ description: "Imported explanation", skillsRequired: ["Accounting", "Audit"] })],
    );
    expect(review.conflicts).toMatchObject([
      {
        field: "description",
        currentValue: "Current explanation",
        draftValue: "Imported explanation",
      },
      {
        field: "skillsRequired",
        currentValue: ["Accounting"],
        draftValue: ["Accounting", "Audit"],
      },
    ]);
    expect(review.publicFacts).toEqual([]);
  });

  it("substantively equal candidates fold silently (text normalization / lane order)", () => {
    const review = computeJobImportReview(
      {
        posting: {
          description: "We simplify month-end closing.",
          skillsRequired: ["Accounting", "Audit"],
          skillsPreferred: [],
        },
        brief: briefOf("Meeting criteria"),
      },
      [
        source({
          description: "  We simplify month-end closing. ",
          skillsRequired: ["Audit", "Accounting"],
          meetCriteria: "Meeting criteria",
        }),
      ],
    );
    expect(review.publicFacts).toEqual([]);
    expect(review.briefMaterials).toEqual([]);
    expect(review.conflicts).toEqual([]);
  });
});

describe("computeJobImportReview first claims and consumption", () => {
  it("the first visible source claims a key; resolving it surfaces the successor re-judged", () => {
    const a = source({ description: "Description A" });
    const b = source({ description: "Description B" });
    const before = computeJobImportReview(emptyCurrent, [a, b]);
    expect(before.publicFacts).toMatchObject([{ sourceId: a.sourceId, value: "Description A" }]);

    // A applied: the human filled the form with A and the field now holds it.
    // B surfaces on the next fold — as a conflict against the applied value.
    const after = computeJobImportReview(
      { ...emptyCurrent, posting: { ...emptyCurrent.posting, description: "Description A" } },
      [{ ...a, resolved: { description: "applied" } }, b],
    );
    expect(after.publicFacts).toEqual([]);
    expect(after.conflicts).toMatchObject([
      { sourceId: b.sourceId, currentValue: "Description A", draftValue: "Description B" },
    ]);
  });

  it("resolved entries never re-appear; a same-keyed question from a second source stays hidden", () => {
    const a = source({
      openQuestions: ["How often can I work remotely?"],
      meetCriteria: "Meeting criteria",
    });
    const b = source({ openQuestions: [" How often can I work remotely? "] });
    const review = computeJobImportReview(emptyCurrent, [
      { ...a, resolved: { "brief:meetCriteria": "dismissed" } },
      b,
    ]);
    // A's dismissed material is consumed; A's question claims its normalized
    // key, so B's identical question folds away.
    expect(review.briefMaterials).toEqual([]);
    expect(review.openQuestions).toMatchObject([{ sourceId: a.sourceId }]);
  });

  it("a hidden equal candidate does not claim — a later different candidate still stands", () => {
    const equal = source({ description: "Current explanation" });
    const different = source({ description: "Alternative explanation" });
    const review = computeJobImportReview(
      { ...emptyCurrent, posting: { ...emptyCurrent.posting, description: "Current explanation" } },
      [equal, different],
    );
    expect(review.conflicts).toMatchObject([{ sourceId: different.sourceId }]);
  });

  it("an empty fragment stands nothing in any quadrant", () => {
    const review = computeJobImportReview(emptyCurrent, [source({})]);
    expect(review.summary).toEqual({
      publicFacts: 0,
      briefMaterials: 0,
      openQuestions: 0,
      conflicts: 0,
    });
  });
});

describe("computeJobImportReview prohibited criteria annotations (ADR-0146)", () => {
  it("a brief-material candidate matching the lexicon carries the prohibited annotation on its target field", () => {
    const review = computeJobImportReview(emptyCurrent, [
      source({
        meetCriteria: "Handled monthly closing independently",
        declineCriteria: "35歳以下は見送る",
      }),
    ]);
    expect(review.briefMaterials).toMatchObject([
      { field: "meetCriteria" },
      {
        field: "declineCriteria",
        prohibited: [{ field: "declineCriteria", entryId: "age-limit-ja", expression: "35歳以下" }],
      },
    ]);
    // The clean candidate carries no annotation key at all.
    expect(review.briefMaterials[0]).not.toHaveProperty("prohibited");
  });

  it("an open-question candidate is judged against its apply target (meetCriteria)", () => {
    const review = computeJobImportReview(emptyCurrent, [
      source({ openQuestions: ["リモート頻度は?", "外国籍でも大丈夫?"] }),
    ]);
    expect(review.openQuestions[0]).not.toHaveProperty("prohibited");
    expect(review.openQuestions[1]).toMatchObject({
      prohibited: [{ field: "meetCriteria", entryId: "nationality-ja", expression: "国籍" }],
    });
  });

  it("the annotation is a courtesy over the CANDIDATE value only — a clean candidate over a contaminated current value stays unannotated (the choke still refuses the merge)", () => {
    const review = computeJobImportReview({ ...emptyCurrent, brief: briefOf("35歳以下は見送る") }, [
      source({ meetCriteria: "Handled monthly closing independently" }),
    ]);
    expect(review.briefMaterials).toMatchObject([{ field: "meetCriteria", mode: "append" }]);
    expect(review.briefMaterials[0]).not.toHaveProperty("prohibited");
  });
});
