import { describe, expect, it } from "vitest";
import { candidateProfileSchema } from "./candidate";
import { jobPostingSchema } from "./job";
import {
  MATCH_RANKING_SECTIONS_MAX,
  MATCH_RANKING_SNIPPET_MAX_LENGTH,
  matchDegradationSchema,
  type MatchExplanation,
  matchExplanationCaptureSchema,
  matchExplanationSchema,
  matchExplanationToCapture,
  matchProposalSchema,
  matchRankingEvidenceSchema,
  matchRankingRowInputSchema,
} from "./match";
import { catchallType, collectObjectDefs } from "./test-helpers";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "./version";

/** Minimal valid canonical documents (parse applies defaults). */
const candidate = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Aiko Tanaka" },
});
const job = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Build the pipeline.",
  hiringOrganization: { name: "matchwire" },
});

const proposal = { candidate, job, score: 0.5, rationale: "Content match on skills." };

describe("matchProposalSchema", () => {
  it("accepts a valid proposal", () => {
    expect(matchProposalSchema.parse(proposal)).toEqual(proposal);
  });

  it("is strict at every level: an unknown key is rejected", () => {
    expect(() => matchProposalSchema.parse({ ...proposal, extra: true })).toThrow();
    for (const def of collectObjectDefs(matchProposalSchema)) {
      expect(catchallType(def)).toBe("never");
    }
  });

  it("enforces the 0..1 score bounds", () => {
    expect(() => matchProposalSchema.parse({ ...proposal, score: -0.01 })).toThrow();
    expect(() => matchProposalSchema.parse({ ...proposal, score: 1.01 })).toThrow();
    expect(matchProposalSchema.parse({ ...proposal, score: 1 }).score).toBe(1);
  });

  it("rejects an empty rationale", () => {
    expect(() => matchProposalSchema.parse({ ...proposal, rationale: "" })).toThrow();
  });

  it("preserves the optional itemRef and rejects an empty one (additive, major 1)", () => {
    const withRef = { ...proposal, itemRef: "33333333-3333-4333-8333-333333333333" };
    expect(matchProposalSchema.parse(withRef)).toEqual(withRef);
    expect(matchProposalSchema.parse(proposal).itemRef).toBeUndefined();
    expect(() => matchProposalSchema.parse({ ...proposal, itemRef: "" })).toThrow();
  });
});

/** A full display-form explanation of format version 1. */
function explanation(): MatchExplanation {
  return {
    formatVersion: 1,
    retrievers: ["dense", "bm25"],
    rankingCount: 4,
    fusedScore: 0.049,
    sections: [
      { section: "skills", snippet: "React/Next.js, TypeScript", weight: 0.033 },
      { section: "description", snippet: "Builds resilient services.", weight: 0.016 },
    ],
    profileVersion: 3,
    jobVersion: null,
    counterfactual: { section: "skills", scoreWithout: 0.24, wouldDisplay: false },
  };
}

/** The format-version-2 sibling: reciprocal evidence and executed stages. */
function explanationV2(): MatchExplanation {
  return {
    ...explanation(),
    formatVersion: 2,
    reciprocal: { forward: 0.7, reverse: 0.35, combined: 0.4666, windowed: true },
    stages: [],
  };
}

describe("matchExplanationSchema / matchExplanationCaptureSchema", () => {
  it("accepts a valid display-form explanation and its capture projection", () => {
    const display = explanation();
    expect(matchExplanationSchema.parse(display)).toEqual(display);
    const capture = matchExplanationToCapture(display);
    expect(matchExplanationCaptureSchema.parse(capture)).toEqual(capture);
  });

  it("capture form is PII-free by construction: a snippet key is rejected (strict)", () => {
    const display = explanation();
    // The capture schema has NO snippet field — a payload smuggling one fails.
    expect(() => matchExplanationCaptureSchema.parse(display)).toThrow();
    expect(() =>
      matchExplanationCaptureSchema.parse({
        ...matchExplanationToCapture(display),
        sections: [{ section: "skills", weight: 0.033, snippet: "leaked resume text" }],
      }),
    ).toThrow();
  });

  it("matchExplanationToCapture deep-equals the display form minus snippets", () => {
    const display = explanation();
    const capture = matchExplanationToCapture(display);
    expect(capture).toEqual({
      ...display,
      sections: display.sections.map(({ section, weight }) => ({ section, weight })),
    });
    expect(JSON.stringify(capture)).not.toContain("snippet");
  });

  it("is strict at every level and pins formatVersion to 1 | 2", () => {
    for (const def of collectObjectDefs(matchExplanationSchema)) {
      expect(catchallType(def)).toBe("never");
    }
    for (const def of collectObjectDefs(matchExplanationCaptureSchema)) {
      expect(catchallType(def)).toBe("never");
    }
    expect(matchExplanationSchema.parse({ ...explanation(), formatVersion: 2 }).formatVersion).toBe(
      2,
    );
    expect(() => matchExplanationSchema.parse({ ...explanation(), formatVersion: 3 })).toThrow();
  });

  it("v2 reciprocal + stages round-trip through display, capture, and the projection", () => {
    const v2 = explanationV2();
    expect(matchExplanationSchema.parse(v2)).toEqual(v2);
    const capture = matchExplanationToCapture(v2);
    expect(matchExplanationCaptureSchema.parse(capture)).toEqual(capture);
    expect(capture.reciprocal).toEqual(v2.reciprocal);
    expect(capture.stages).toEqual(v2.stages);
    expect(JSON.stringify(capture)).not.toContain("snippet");
    // v1 payloads (no reciprocal / stages keys) keep parsing — additive only.
    expect(matchExplanationCaptureSchema.parse(matchExplanationToCapture(explanation()))).toEqual(
      matchExplanationToCapture(explanation()),
    );
  });

  it("reciprocal scores are bounded (0, 1]; reverse is nullable; windowed is required", () => {
    const v2 = explanationV2();
    const evidence = { forward: 0.7, reverse: 0.35, combined: 0.4666, windowed: true };
    const withReciprocal = (reciprocal: unknown) =>
      matchExplanationSchema.parse({ ...v2, reciprocal });
    expect(withReciprocal({ ...evidence, reverse: null }).reciprocal?.reverse).toBeNull();
    expect(() => withReciprocal({ ...evidence, forward: 0 })).toThrow();
    expect(() => withReciprocal({ ...evidence, combined: 1.01 })).toThrow();
    expect(() => withReciprocal({ ...evidence, reverse: 0 })).toThrow();
    const { windowed: _dropped, ...missingWindowed } = evidence;
    expect(() => withReciprocal(missingWindowed)).toThrow();
  });

  it("stage ids are regex-locked: grammar separators and unknown kinds are rejected", () => {
    const v2 = explanationV2();
    const withStages = (stages: unknown) => matchExplanationSchema.parse({ ...v2, stages });
    expect(withStages(["learned:w1", "fair:policy.a"]).stages).toEqual([
      "learned:w1",
      "fair:policy.a",
    ]);
    expect(() => withStages(["learned:UPPER"])).toThrow();
    expect(() => withStages(["learned:w1+fair:p"])).toThrow();
    expect(() => withStages(["boost:w1"])).toThrow();
    expect(() => withStages(["learned:"])).toThrow();
  });

  it("nullable pins and counterfactual: null accepted, absence rejected", () => {
    const nulled = {
      ...explanation(),
      profileVersion: null,
      jobVersion: null,
      counterfactual: null,
    };
    expect(matchExplanationSchema.parse(nulled)).toEqual(nulled);
    const { counterfactual: _dropped, ...missing } = explanation();
    expect(() => matchExplanationSchema.parse(missing)).toThrow();
  });

  it("MCP/REST compatibility: a proposal validates with and without explanation", () => {
    const withExplanation = { ...proposal, explanation: explanation() };
    expect(matchProposalSchema.parse(withExplanation)).toEqual(withExplanation);
    expect(matchProposalSchema.parse(proposal).explanation).toBeUndefined();
  });
});

describe("matchDegradationSchema", () => {
  const notice = { reason: "index_pending", message: "the matching index is not ready" };

  it("parses the index_pending notice and stays strict (unknown keys rejected)", () => {
    expect(matchDegradationSchema.parse(notice)).toEqual(notice);
    for (const def of collectObjectDefs(matchDegradationSchema)) {
      expect(catchallType(def)).toBe("never");
    }
    expect(() => matchDegradationSchema.parse({ ...notice, backend: "tei" })).toThrow();
  });

  it("parses the additive precompute_pending reason (the precomputed-ranking gap)", () => {
    const pending = { ...notice, reason: "precompute_pending" };
    expect(matchDegradationSchema.parse(pending)).toEqual(pending);
  });

  it("rejects an unknown reason and an empty message (enum grows additively only)", () => {
    expect(() =>
      matchDegradationSchema.parse({ ...notice, reason: "embeddings_unavailable" }),
    ).toThrow();
    expect(() => matchDegradationSchema.parse({ ...notice, message: "" })).toThrow();
  });
});

describe("matchRankingEvidenceSchema / matchRankingRowInputSchema", () => {
  const section = (index: number, snippetLength = 12) => ({
    section: `section-${index}`,
    weight: 1 / (index + 1),
    snippet: "€".repeat(snippetLength),
  });
  const evidence = (count: number, snippetLength?: number) => ({
    sections: Array.from({ length: count }, (_, index) => section(index, snippetLength)),
  });

  it("accepts five sections with 160-character snippets and known keys only", () => {
    const accepted = evidence(MATCH_RANKING_SECTIONS_MAX, MATCH_RANKING_SNIPPET_MAX_LENGTH);
    expect(matchRankingEvidenceSchema.parse(accepted)).toEqual(accepted);
    expect(MATCH_RANKING_SECTIONS_MAX).toBe(5);
    expect(MATCH_RANKING_SNIPPET_MAX_LENGTH).toBe(160);
  });

  it("rejects six sections, a 161-character snippet, and unknown keys at both levels", () => {
    expect(() => matchRankingEvidenceSchema.parse(evidence(6))).toThrow();
    expect(() => matchRankingEvidenceSchema.parse(evidence(1, 161))).toThrow();
    expect(() => matchRankingEvidenceSchema.parse(evidence(0))).toThrow();
    expect(() => matchRankingEvidenceSchema.parse({ ...evidence(1), extra: true })).toThrow();
    expect(() =>
      matchRankingEvidenceSchema.parse({ sections: [{ ...section(0), extra: true }] }),
    ).toThrow();
    for (const def of collectObjectDefs(matchRankingEvidenceSchema)) {
      expect(catchallType(def)).toBe("never");
    }
  });

  const row = {
    counterpartId: "3f2c9b2e-7a5d-4e1b-9c3a-2d6e8f1a0b47",
    rank: 0,
    forwardScore: 0.8,
    fusedScore: 0.05,
    rankingCount: 2,
    retrievers: ["dense", "bm25"],
    sections: evidence(2).sections,
    profileVersion: 3,
    jobVersion: null,
    rankerVersion: "content-rrf-v1",
    computedAt: new Date("2026-01-01T00:00:00Z"),
  };

  it("accepts a well-formed row and is strict at every level", () => {
    expect(matchRankingRowInputSchema.parse(row)).toEqual(row);
    expect(() => matchRankingRowInputSchema.parse({ ...row, organizationId: "x" })).toThrow();
    for (const def of collectObjectDefs(matchRankingRowInputSchema)) {
      expect(catchallType(def)).toBe("never");
    }
  });

  it("rejects forwardScore 1.01, rank -1, an empty retrievers list, and an empty rankerVersion", () => {
    expect(() => matchRankingRowInputSchema.parse({ ...row, forwardScore: 1.01 })).toThrow();
    expect(() => matchRankingRowInputSchema.parse({ ...row, rank: -1 })).toThrow();
    expect(() => matchRankingRowInputSchema.parse({ ...row, retrievers: [] })).toThrow();
    expect(() => matchRankingRowInputSchema.parse({ ...row, rankerVersion: "" })).toThrow();
    expect(() =>
      matchRankingRowInputSchema.parse({ ...row, counterpartId: "not-a-uuid" }),
    ).toThrow();
  });
});
