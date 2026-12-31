import { matchExplanationSchema, type MatchReciprocal } from "@matchwire/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildMatchExplanation,
  buildMatchRationale,
  type CombineContext,
  harmonicMean,
  MATCH_RANKER_VERSION,
  MATCH_RANKER_VERSION_DENSE,
  MATCH_RRF_K,
  type MatchJobsForPersonInput,
  type MatchPersonsForJobInput,
  type MatchRetriever,
  matchRankerVersion,
  type MatchSectionEvidence,
  normalizeMatchScore,
  passthroughCombine,
  RECIPROCAL_REVERSE_FLOOR,
  reciprocalCombine,
} from "./match";

/**
 * `buildMatchExplanation` is a pure projection of retrieval evidence. Its
 * counterfactual is the engine's own arithmetic, exactly reproducible.
 *
 * The independent oracle uses dyadic rationals, which are exact in
 * binary floating point, so every expected value below is a HAND-DERIVED
 * constant from the ADR-0021 formula `min(1, fusedScore·(k+1)/rankingCount)`
 * with k = 60, asserted with strict `toBe` — never recomputed by calling
 * `normalizeMatchScore` or `harmonicMean`. Derivation, with rankingCount 61
 * (denominator 61/61 = 1) and reverse evidence 0.75:
 *
 *   score          = min(1, 0.75 / 1)          = 0.75
 *   forwardWithout = min(1, (0.75 − 0.5) / 1)  = 0.25
 *   scoreWithout   = 2·0.25·0.75 / (0.25+0.75) = 0.375   (reverse 0.75)
 *   scoreWithout   = forwardWithout            = 0.25    (reverse null — legacy)
 */

const evidence: MatchSectionEvidence[] = [
  { section: "skills", snippet: "React/Next.js, TypeScript", weight: 0.5 },
  { section: "description", snippet: "Builds resilient services.", weight: 0.25 },
];

const reciprocal: MatchReciprocal = {
  forward: 0.75,
  reverse: 0.75,
  combined: 0.75,
  windowed: true,
};

const base = {
  retrievers: ["dense", "bm25"] satisfies MatchRetriever[],
  evidence,
  fusedScore: 0.75,
  rankingCount: 61,
  minScore: 0.5,
  pins: { profileVersion: 3, jobVersion: null },
  reciprocal,
  stages: [] as string[],
};

/** Legacy sibling (a pre-precompute explanation): no reverse value, forward was the final score. */
const tailReciprocal: MatchReciprocal = {
  forward: 0.75,
  reverse: null,
  combined: 0.75,
  windowed: false,
};

/** Hand-derived (see module comment) — NOT computed from the implementation. */
const EXPECTED_SCORE_WITHOUT_WINDOWED = 0.375;
const EXPECTED_SCORE_WITHOUT_TAIL = 0.25;

describe("buildMatchExplanation", () => {
  it("projects evidence to a schema-valid v2 explanation with the pins and stage facts", () => {
    const explanation = buildMatchExplanation(base);
    expect(matchExplanationSchema.parse(explanation)).toEqual(explanation);
    expect(explanation.formatVersion).toBe(2);
    expect(explanation.retrievers).toEqual(["dense", "bm25"]);
    expect(explanation.rankingCount).toBe(61);
    expect(explanation.fusedScore).toBe(0.75);
    expect(explanation.profileVersion).toBe(3);
    expect(explanation.jobVersion).toBeNull();
    expect(explanation.sections).toEqual(evidence);
    expect(explanation.reciprocal).toEqual(reciprocal);
    expect(explanation.stages).toEqual([]);
  });

  it("dense-only retrieve (ADR-0103) projects retrievers: ['dense'], schema-valid", () => {
    const explanation = buildMatchExplanation({ ...base, retrievers: ["dense"] });
    expect(matchExplanationSchema.parse(explanation)).toEqual(explanation);
    expect(explanation.retrievers).toEqual(["dense"]);
  });

  it("windowed counterfactual re-combines: harmonic(forwardWithout, reverse), hand-derived", () => {
    const explanation = buildMatchExplanation(base);
    expect(explanation.counterfactual).not.toBeNull();
    expect(explanation.counterfactual?.section).toBe("skills");
    expect(explanation.counterfactual?.scoreWithout).toBe(EXPECTED_SCORE_WITHOUT_WINDOWED);
  });

  it("a null reverse (legacy explanation) keeps the raw forward arithmetic, hand-derived", () => {
    const explanation = buildMatchExplanation({ ...base, reciprocal: tailReciprocal });
    expect(explanation.counterfactual?.scoreWithout).toBe(EXPECTED_SCORE_WITHOUT_TAIL);
  });

  it("the recombination keys on the reverse VALUE, not the windowed flag: a non-null reverse with windowed=false still re-combines", () => {
    // The combine used `reverse` (evidence or the floor); `windowed` only
    // names which of the two it was — so the counterfactual follows `reverse`.
    const explanation = buildMatchExplanation({
      ...base,
      reciprocal: { ...reciprocal, windowed: false },
    });
    expect(explanation.counterfactual?.scoreWithout).toBe(EXPECTED_SCORE_WITHOUT_WINDOWED);
  });

  it("wouldDisplay compares scoreWithout against the returned set's minimum score", () => {
    const displayed = buildMatchExplanation({
      ...base,
      minScore: EXPECTED_SCORE_WITHOUT_WINDOWED,
    });
    expect(displayed.counterfactual?.wouldDisplay).toBe(true); // >= is inclusive
    const dropped = buildMatchExplanation({
      ...base,
      minScore: EXPECTED_SCORE_WITHOUT_WINDOWED + 1e-9,
    });
    expect(dropped.counterfactual?.wouldDisplay).toBe(false);
  });

  it("<2 sections ⇒ counterfactual is null (removing the only evidence is vacuous)", () => {
    const single = buildMatchExplanation({ ...base, evidence: evidence.slice(0, 1) });
    expect(single.counterfactual).toBeNull();
    expect(single.sections).toHaveLength(1);
    const empty = buildMatchExplanation({ ...base, evidence: [] });
    expect(empty.counterfactual).toBeNull();
  });

  it("property: scoreWithout ≤ the pair's combined score, windowed or not", () => {
    fc.assert(
      fc.property(
        // Realistic RRF magnitudes: weights are sums of 1/(k+rank+1) terms.
        fc.double({ min: 1e-6, max: 10, noNaN: true }),
        fc.double({ min: 1e-6, max: 10, noNaN: true }),
        fc.double({ min: 1e-6, max: 10, noNaN: true }),
        fc.integer({ min: 1, max: 64 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.option(fc.double({ min: 1e-6, max: 1, noNaN: true }), { nil: undefined }),
        (topWeight, secondWeight, extra, rankingCount, minScore, reverse) => {
          const fusedScore = topWeight + secondWeight + extra;
          const [w1, w2] =
            topWeight >= secondWeight ? [topWeight, secondWeight] : [secondWeight, topWeight];
          // Derive the ADR-0021 normalization independently instead of
          // calling `normalizeMatchScore` from the implementation under test.
          const forward = Math.min(1, (fusedScore * (MATCH_RRF_K + 1)) / rankingCount);
          const combined =
            reverse === undefined ? forward : (2 * forward * reverse) / (forward + reverse);
          const explanation = buildMatchExplanation({
            retrievers: ["dense", "bm25"],
            evidence: [
              { section: "skills", snippet: "a", weight: w1 },
              { section: "summary", snippet: "b", weight: w2 },
            ],
            fusedScore,
            rankingCount,
            minScore,
            pins: { profileVersion: null, jobVersion: null },
            reciprocal: {
              forward,
              reverse: reverse ?? null,
              combined,
              windowed: reverse !== undefined,
            },
            stages: [],
          });
          expect(explanation.counterfactual).not.toBeNull();
          expect(explanation.counterfactual?.scoreWithout ?? Number.NaN).toBeLessThanOrEqual(
            combined,
          );
        },
      ),
    );
  });
});

describe("matchRankerVersion (composed grammar)", () => {
  it("pins the locked base ids (:2 = the precomputed serve); undefined (major-1 proposal) maps to hybrid", () => {
    expect(MATCH_RANKER_VERSION).toBe("match:reciprocal-rrf:2");
    expect(MATCH_RANKER_VERSION_DENSE).toBe("match:reciprocal-rrf-dense:2");
    expect(matchRankerVersion(["dense", "bm25"])).toBe(MATCH_RANKER_VERSION);
    expect(matchRankerVersion(["dense"])).toBe(MATCH_RANKER_VERSION_DENSE);
    expect(matchRankerVersion(undefined)).toBe(MATCH_RANKER_VERSION);
  });

  it("maps every retrievers × stages combination to the exact locked string, all distinct", () => {
    const stageSets: string[][] = [[], ["learned:w1"], ["fair:p1"], ["learned:w1", "fair:p1"]];
    const stamped = new Set<string>();
    for (const retrievers of [["dense", "bm25"], ["dense"]] satisfies MatchRetriever[][]) {
      for (const stages of stageSets) {
        stamped.add(matchRankerVersion(retrievers, stages));
      }
    }
    expect([...stamped].sort()).toEqual(
      [
        "match:reciprocal-rrf:2",
        "match:reciprocal-rrf:2+learned:w1",
        "match:reciprocal-rrf:2+fair:p1",
        "match:reciprocal-rrf:2+learned:w1+fair:p1",
        "match:reciprocal-rrf-dense:2",
        "match:reciprocal-rrf-dense:2+learned:w1",
        "match:reciprocal-rrf-dense:2+fair:p1",
        "match:reciprocal-rrf-dense:2+learned:w1+fair:p1",
      ].sort(),
    );
    expect(stamped.size).toBe(8);
  });

  it("enforces the stage-id regex and the learned-before-fair order", () => {
    expect(() => matchRankerVersion(["dense"], ["learned:UPPER"])).toThrow(RangeError);
    expect(() => matchRankerVersion(["dense"], ["learned:a+b"])).toThrow(RangeError);
    expect(() => matchRankerVersion(["dense"], ["boost:x"])).toThrow(RangeError);
    expect(() => matchRankerVersion(["dense"], ["fair:p1", "learned:w1"])).toThrow(RangeError);
    expect(() => matchRankerVersion(["dense"], ["learned:a", "learned:b"])).toThrow(RangeError);
  });
});

describe("reciprocal constants (versioned ranker behavior — pinned)", () => {
  it("pins the RRF dampening constant and the reverse floor; the read-time window is gone with :2", () => {
    expect(MATCH_RRF_K).toBe(60);
    expect(RECIPROCAL_REVERSE_FLOOR).toBeGreaterThan(0);
    expect(RECIPROCAL_REVERSE_FLOOR).toBe(0.01);
    // No window survives into the served pipeline: the combine context
    // carries only the reverse evidence and the floor (compile-time pin —
    // a `window` member would type-check a reintroduction).
    type ContextHasNoWindow = "window" extends keyof CombineContext ? false : true;
    const pin: ContextHasNoWindow = true;
    expect(pin).toBe(true);
  });
});

describe("harmonicMean", () => {
  it("rejects non-positive inputs (the floor keeps real inputs positive)", () => {
    expect(() => harmonicMean(0, 0.5)).toThrow(RangeError);
    expect(() => harmonicMean(0.5, -1)).toThrow(RangeError);
  });

  it("property: symmetric, monotone in each argument, bounded (0, 1], ≤ arithmetic mean", () => {
    const score = fc.double({ min: 1e-9, max: 1, noNaN: true });
    fc.assert(
      fc.property(score, score, score, (a, b, c) => {
        const mean = harmonicMean(a, b);
        expect(mean).toBeGreaterThan(0);
        expect(mean).toBeLessThanOrEqual(1);
        expect(mean).toBe(harmonicMean(b, a));
        const arithmeticMean = (a + b) / 2;
        expect(mean).toBeLessThanOrEqual(arithmeticMean + 1e-12);
        // Monotone: raising one side never lowers the mean.
        const higher = Math.min(1, b + c);
        expect(harmonicMean(a, higher)).toBeGreaterThanOrEqual(mean - 1e-12);
        // Min-dominated: the mean never exceeds twice the weaker side.
        expect(mean).toBeLessThanOrEqual(2 * Math.min(a, b));
      }),
    );
  });

  it("property: the floor demotes — absent reverse evidence ranks below any same-forward owner with real evidence", () => {
    const forward = fc.double({ min: 1e-6, max: 1, noNaN: true });
    const real = fc.double({
      min: RECIPROCAL_REVERSE_FLOOR + 1e-9,
      max: 1,
      noNaN: true,
    });
    fc.assert(
      fc.property(forward, real, (f, reverse) => {
        expect(harmonicMean(f, RECIPROCAL_REVERSE_FLOOR)).toBeLessThan(harmonicMean(f, reverse));
      }),
    );
  });
});

describe("reciprocalCombine / passthroughCombine", () => {
  const ctx = (reverse: Record<string, number>): CombineContext => ({
    direction: "person->jobs",
    reverse: new Map(Object.entries(reverse)),
    floor: RECIPROCAL_REVERSE_FLOOR,
  });

  it("re-scores EVERY row by harmonic mean — the floor where no reverse entry exists — and sorts by combined score", () => {
    const fused = [
      { id: "a", score: 0.9 },
      { id: "b", score: 0.8 },
      { id: "c", score: 0.7 }, // no reverse entry: floored, not left one-sided
      { id: "d", score: 0.6 }, // no reverse entry
    ];
    const combined = reciprocalCombine(fused, ctx({ a: RECIPROCAL_REVERSE_FLOOR, b: 0.8 }));
    // b (harmonic 0.8) overtakes a (floored); c and d are floored too and
    // follow by their (lower) forward scores — every score is a harmonic mean.
    expect(combined.map((entry) => entry.id)).toEqual(["b", "a", "c", "d"]);
    expect(combined[0]?.score).toBeCloseTo(0.8, 12);
    expect(combined[1]?.score).toBeCloseTo(harmonicMean(0.9, RECIPROCAL_REVERSE_FLOOR), 12);
    expect(combined[2]?.score).toBeCloseTo(harmonicMean(0.7, RECIPROCAL_REVERSE_FLOOR), 12);
    expect(combined[3]?.score).toBeCloseTo(harmonicMean(0.6, RECIPROCAL_REVERSE_FLOOR), 12);
    // No row keeps its raw forward score: there is no window tail.
    for (const entry of combined) expect(entry.score).toBeLessThan(0.81);
  });

  it("a row with real reverse evidence overtakes a higher-forward row without it, wherever it sits in the forward order", () => {
    const fused = [
      { id: "star", score: 0.9 },
      { id: "mid", score: 0.5 },
      { id: "tail", score: 0.3 }, // last on forward, but the only row with evidence
    ];
    const combined = reciprocalCombine(fused, ctx({ tail: 0.4 }));
    expect(combined.map((entry) => entry.id)).toEqual(["tail", "star", "mid"]);
    expect(combined[0]?.score).toBeCloseTo(harmonicMean(0.3, 0.4), 12);
  });

  it("is stable: equal combined scores keep forward order", () => {
    const fused = [
      { id: "x", score: 0.5 },
      { id: "y", score: 0.5 },
    ];
    const combined = reciprocalCombine(fused, ctx({ x: 0.5, y: 0.5 }));
    expect(combined.map((entry) => entry.id)).toEqual(["x", "y"]);
  });

  it("passthroughCombine is the identity (the pre-reciprocal regression twin)", () => {
    const fused = [
      { id: "a", score: 0.9 },
      { id: "b", score: 0.8 },
    ];
    expect(passthroughCombine(fused, ctx({ a: 0.01, b: 0.99 }))).toEqual(fused);
  });
});

describe("normalizeMatchScore", () => {
  it("throws a RangeError when rankingCount is zero or negative", () => {
    expect(() => normalizeMatchScore(0.5, 0)).toThrowError(RangeError);
    expect(() => normalizeMatchScore(0.5, 0)).toThrowError(/at least one fused ranking/);
    expect(() => normalizeMatchScore(0.5, -1)).toThrowError(RangeError);
    expect(() => normalizeMatchScore(0.5, -1)).toThrowError(/at least one fused ranking/);
  });
});

// The shipped rationale is a pure string projection, so deterministic unit
// tests are its quality gate.
describe("buildMatchRationale", () => {
  it("falls back to a bare content-match label when there is no evidence", () => {
    expect(buildMatchRationale([])).toBe("Content match.");
  });

  it("names the matched sections (top 3) and quotes the strongest snippet", () => {
    const rationale = buildMatchRationale([
      { section: "skills", snippet: "React/Next.js, TypeScript", weight: 0.5 },
      { section: "description", snippet: "Builds resilient services.", weight: 0.25 },
      { section: "experience", snippet: "5 years backend", weight: 0.125 },
      { section: "education", snippet: "never shown — beyond the top 3", weight: 0.0625 },
    ]);
    expect(rationale).toBe(
      'Content match on skills, description, experience — strongest evidence: "React/Next.js, TypeScript"',
    );
  });

  it("truncates a long strongest snippet to 120 chars with an ellipsis", () => {
    const longSnippet = "a".repeat(200);
    const rationale = buildMatchRationale([
      { section: "skills", snippet: longSnippet, weight: 0.5 },
    ]);
    expect(rationale).toContain(`"${"a".repeat(119)}…"`);
    expect(rationale).not.toContain("a".repeat(120));
  });
});

describe("limits active engine matches to one per organization and candidate by default", () => {
  it("the rule is engine-internal: neither input type carries an opt-out field", () => {
    // Compile-time pin — adding the reviewed-and-rejected caller arm to either
    // input type flips these conditional types and fails the build.
    type PersonsInputHasNoOptOut =
      "excludeActiveCandidacyElsewhere" extends keyof MatchPersonsForJobInput ? false : true;
    type JobsInputHasNoOptOut =
      "excludeActiveCandidacyElsewhere" extends keyof MatchJobsForPersonInput ? false : true;
    const personsPin: PersonsInputHasNoOptOut = true;
    const jobsPin: JobsInputHasNoOptOut = true;
    expect(personsPin).toBe(true);
    expect(jobsPin).toBe(true);
  });
});

describe("refusals block both directions while declines block only employer searches (ADR-0137)", () => {
  it("the gates are engine-internal: neither input type carries a refusal/decline opt-out field", () => {
    // Compile-time pin — the ADR-0137 asymmetry lives in the seam; a caller
    // arm in either direction would let a serve path re-admit or widen it.
    type PersonsInputHasNoDeclineArm = "excludeDeclined" extends keyof MatchPersonsForJobInput
      ? false
      : true;
    type PersonsInputHasNoRefusalArm = "includeRefused" extends keyof MatchPersonsForJobInput
      ? false
      : true;
    type JobsInputHasNoDeclineArm = "excludeDeclined" extends keyof MatchJobsForPersonInput
      ? false
      : true;
    type JobsInputHasNoRefusalArm = "includeRefused" extends keyof MatchJobsForPersonInput
      ? false
      : true;
    const personsDeclinePin: PersonsInputHasNoDeclineArm = true;
    const personsRefusalPin: PersonsInputHasNoRefusalArm = true;
    const jobsDeclinePin: JobsInputHasNoDeclineArm = true;
    const jobsRefusalPin: JobsInputHasNoRefusalArm = true;
    expect(personsDeclinePin).toBe(true);
    expect(personsRefusalPin).toBe(true);
    expect(jobsDeclinePin).toBe(true);
    expect(jobsRefusalPin).toBe(true);
  });
});
