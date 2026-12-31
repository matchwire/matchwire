import { describe, expect, it } from "vitest";
import { FEATURE_REGISTRY_V1, type PairFeatureVector } from "./learned";
import {
  buildSignalIndex,
  buildTrainingDataset,
  type CapturedExposure,
  type CapturedSignal,
  estimateHoldoutValue,
  fitLearnedWeights,
  labelExposure,
  splitByGroup,
  type TrainingEvent,
  trainLearnedArtifact,
} from "./learned-train";

/**
 * The trainer's math, hand-derived. GD expectations run ONE iteration so the
 * oracle is a closed-form constant: with zero init every prediction is
 * sigmoid(0) = 0.5, so the first gradient is Σ wᵢ(0.5 − yᵢ)xᵢ over the
 * importance weights wᵢ = 1/propensity(rankᵢ), divided by N (IPS) or Σwᵢ
 * (SNIPS), times step 0.5.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const VIEWER = "22222222-2222-4222-8222-222222222222";
const JOB = "33333333-3333-4333-8333-333333333333";
const PERSON = "44444444-4444-4444-8444-444444444444";
const OTHER_JOB = "66666666-6666-4666-8666-666666666666";

function vector(overrides: Partial<PairFeatureVector> = {}): PairFeatureVector {
  return {
    forward: 0,
    reverse: 0,
    combined: 0,
    forwardRank: 0,
    rankingCount: 0,
    retrieverCount: 0,
    topSectionWeight: 0,
    ...overrides,
  };
}

function event(overrides: Partial<TrainingEvent>): TrainingEvent {
  return { features: vector(), label: 0, rank: 0, groupKey: "g", ...overrides };
}

const at = (iso: string) => new Date(iso);

function exposure(overrides: Partial<CapturedExposure> = {}): CapturedExposure {
  return {
    organizationId: ORG,
    viewerToken: VIEWER,
    itemKind: "job",
    itemRef: JOB,
    rank: 0,
    setHash: "hash",
    occurredAt: at("2026-07-01T00:00:00.000Z"),
    context: null,
    ...overrides,
  };
}

function interested(overrides: Partial<CapturedSignal> = {}): CapturedSignal {
  return {
    organizationId: ORG,
    table: "interests",
    direction: "person_to_job",
    actorToken: VIEWER,
    personToken: VIEWER,
    jobId: JOB,
    kind: "interested",
    occurredAt: at("2026-07-02T00:00:00.000Z"),
    ...overrides,
  };
}

describe("labelExposure (attribution join)", () => {
  const label = (signals: CapturedSignal[], exp = exposure()) =>
    labelExposure(exp, buildSignalIndex(signals), 14);

  it("positive: interested within the window, viewer↔actor and pair-consistent", () => {
    expect(label([interested()])).toBe(1);
  });

  it("positive: a positive outcome within the window (job impression joins the pair)", () => {
    expect(
      label([
        {
          organizationId: ORG,
          table: "match_outcomes",
          personToken: VIEWER,
          jobId: JOB,
          kind: "mutual_interest",
          occurredAt: at("2026-07-10T00:00:00.000Z"),
        },
      ]),
    ).toBe(1);
  });

  it("not positive: outside the attribution window (or before the exposure)", () => {
    expect(label([interested({ occurredAt: at("2026-07-16T00:00:00.001Z") })])).toBe(0);
    expect(label([interested({ occurredAt: at("2026-06-30T00:00:00.000Z") })])).toBe(0);
    // Boundary: strictly after the exposure, inclusive at the window end.
    expect(label([interested({ occurredAt: at("2026-07-01T00:00:00.000Z") })])).toBe(0);
    expect(label([interested({ occurredAt: at("2026-07-15T00:00:00.000Z") })])).toBe(1);
  });

  it("not positive: wrong direction for the impression kind", () => {
    expect(label([interested({ direction: "job_to_person", personToken: JOB })])).toBe(0);
  });

  it("not positive: weak verbs and negatives never label", () => {
    expect(label([interested({ kind: "saved" })])).toBe(0);
    expect(label([interested({ kind: "dismissed" })])).toBe(0);
    expect(label([interested({ kind: "not_interested" })])).toBe(0);
    expect(
      label([
        {
          organizationId: ORG,
          table: "match_outcomes",
          personToken: VIEWER,
          jobId: JOB,
          kind: "withdrawn",
          occurredAt: at("2026-07-02T00:00:00.000Z"),
        },
      ]),
    ).toBe(0);
  });

  it("not positive: another organization's identical pair never attributes", () => {
    expect(label([interested({ organizationId: "99999999-9999-4999-8999-999999999999" })])).toBe(0);
  });

  it("person impressions join on the acting staff viewer and the shown person", () => {
    const shownPerson = exposure({ itemKind: "person", itemRef: PERSON });
    const staffActs = interested({
      direction: "job_to_person",
      actorToken: VIEWER,
      personToken: PERSON,
    });
    expect(labelExposure(shownPerson, buildSignalIndex([staffActs]), 14)).toBe(1);
    // A different staff member's interest does not attribute to this viewer.
    const otherActs = interested({
      direction: "job_to_person",
      actorToken: "55555555-5555-4555-8555-555555555555",
      personToken: PERSON,
    });
    expect(labelExposure(shownPerson, buildSignalIndex([otherActs]), 14)).toBe(0);
  });

  it("not positive: outcomes never label person impressions — the shown person's positive outcome elsewhere is not this viewer's signal", () => {
    const shownPerson = exposure({ itemKind: "person", itemRef: PERSON });
    for (const kind of ["mutual_interest", "agreed", "hired"]) {
      // Same organization, but a job this viewer never browsed: the
      // person-only proxy would have labeled every impression of the person.
      const positiveElsewhere: CapturedSignal = {
        organizationId: ORG,
        table: "match_outcomes",
        personToken: PERSON,
        jobId: OTHER_JOB,
        kind,
        occurredAt: at("2026-07-02T00:00:00.000Z"),
      };
      expect(labelExposure(shownPerson, buildSignalIndex([positiveElsewhere]), 14)).toBe(0);
    }
  });
});

describe("fitLearnedWeights (deterministic weighted logistic GD)", () => {
  const twoEvents: TrainingEvent[] = [
    event({ features: vector({ forward: 1 }), label: 1, rank: 0 }), // importance 1
    event({ features: vector({ forward: 1 }), label: 0, rank: 2 }), // importance 2
  ];

  it("one IPS iteration matches the hand-derived constants exactly", () => {
    const { weights, bias } = fitLearnedWeights(twoEvents, {
      estimator: "ips",
      iterations: 1,
      step: 0.5,
    });
    // gradient: (1·(0.5−1) + 2·(0.5−0)) = 0.5; update = −0.5·0.5/2 = −0.125
    expect(bias).toBe(-0.125);
    expect(weights.forward).toBe(-0.125);
    expect(weights.reverse).toBe(0);
  });

  it("one SNIPS iteration self-normalizes by Σ importance (hand-derived)", () => {
    const { weights, bias } = fitLearnedWeights(twoEvents, {
      estimator: "snips",
      iterations: 1,
      step: 0.5,
    });
    // Same gradient, denominator Σw = 3: update = −0.5·0.5/3 = −1/12
    expect(bias).toBeCloseTo(-1 / 12, 12);
    expect(weights.forward).toBeCloseTo(-1 / 12, 12);
    // IPS ≠ SNIPS on the same fixture — the estimators are distinct.
    expect(bias).not.toBe(-0.125);
  });

  it("is deterministic at full depth and learns the separating direction", () => {
    const events: TrainingEvent[] = [
      event({ features: vector({ combined: 0.9 }), label: 1, rank: 0, groupKey: "g1" }),
      event({ features: vector({ combined: 0.2 }), label: 0, rank: 1, groupKey: "g1" }),
      event({ features: vector({ combined: 0.8 }), label: 1, rank: 0, groupKey: "g2" }),
      event({ features: vector({ combined: 0.1 }), label: 0, rank: 1, groupKey: "g2" }),
    ];
    const first = fitLearnedWeights(events, { estimator: "snips" });
    const second = fitLearnedWeights(events, { estimator: "snips" });
    expect(second).toEqual(first);
    expect(first.weights.combined).toBeGreaterThan(0); // positives had higher combined
  });

  it("an empty dataset yields the zero model", () => {
    expect(fitLearnedWeights([], { estimator: "snips" })).toEqual({
      weights: Object.fromEntries(FEATURE_REGISTRY_V1.map((name) => [name, 0])),
      bias: 0,
    });
  });
});

describe("splitByGroup / estimateHoldoutValue", () => {
  it("splits whole groups deterministically (same key, same side, every run)", () => {
    const events = ["g1", "g2", "g3", "g4", "g5"].flatMap((groupKey) => [
      event({ groupKey }),
      event({ groupKey, rank: 1 }),
    ]);
    const first = splitByGroup(events);
    const second = splitByGroup(events);
    expect(second).toEqual(first);
    const sides = new Map<string, "train" | "holdout">(
      first.train.map((trainEvent) => [trainEvent.groupKey, "train"]),
    );
    for (const holdoutEvent of first.holdout) {
      expect(sides.get(holdoutEvent.groupKey)).toBeUndefined();
    }
    expect(first.train.length + first.holdout.length).toBe(events.length);
  });

  it("hand-derived PBM estimate: a model that swaps two logged ranks re-weights by the propensity ratio", () => {
    const events: TrainingEvent[] = [
      event({ features: vector({ forward: 1 }), label: 0, rank: 0, groupKey: "g" }),
      event({ features: vector({ forward: 0 }), label: 1, rank: 1, groupKey: "g" }),
    ];
    // Negative forward weight ranks the second event first.
    const report = estimateHoldoutValue(events, {
      weights: { ...vector({ forward: -1 }) },
      bias: 0,
    });
    // ratios: promoted = p(0)/p(1) = log2(3); demoted = p(1)/p(0) = 1/log2(3)
    const promoted = Math.log2(3);
    const demoted = 1 / Math.log2(3);
    expect(report.trainedPolicyValue).toBeCloseTo(promoted / (promoted + demoted), 12);
    expect(report.loggingPolicyValue).toBe(0.5);
    expect(report.events).toBe(2);
    expect(report.positives).toBe(1);
    // The identity model keeps the logged order: both ratios 1.
    const identity = estimateHoldoutValue(events, { weights: vector(), bias: 0 });
    expect(identity.trainedPolicyValue).toBe(0.5);
  });
});

describe("buildTrainingDataset / trainLearnedArtifact", () => {
  const v2Context = (forward: number, rank: number) => ({
    explanation: {
      formatVersion: 2,
      retrievers: ["dense", "bm25"],
      rankingCount: 4,
      fusedScore: 0.05,
      sections: [{ section: "skills", weight: 0.03 }],
      profileVersion: null,
      jobVersion: null,
      counterfactual: null,
      reciprocal: { forward, reverse: 0.5, combined: 0.5, windowed: true },
      stages: [],
    },
    rankHint: rank,
  });

  it("skips rows without a v2 (reciprocal) explanation and features the rest per logged group", () => {
    const dataset = buildTrainingDataset(
      [
        exposure({ rank: 0, context: v2Context(0.9, 0) }),
        exposure({ rank: 1, itemRef: PERSON, context: v2Context(0.7, 1) }),
        exposure({ rank: 2, itemRef: JOB, context: { explanation: { formatVersion: 1 } } }),
        exposure({ rank: 3, itemRef: JOB, context: null }),
      ],
      [interested()],
      14,
    );
    expect(dataset.skipped).toBe(2);
    expect(dataset.groups).toBe(1);
    expect(dataset.events).toHaveLength(2);
    expect(dataset.events[0]?.label).toBe(1); // the interested job at rank 0
    expect(dataset.events[0]?.features.forwardRank).toBe(0);
    expect(dataset.events[1]?.features.forwardRank).toBe(1);
  });

  it("trains a byte-stable, schema-valid artifact given a fixed dataset and injected trainedAt", () => {
    const dataset = buildTrainingDataset(
      ["a1", "a2", "b1", "b2"].flatMap((hash, groupIndex) =>
        [0, 1].map((rank) =>
          exposure({
            setHash: hash,
            rank,
            itemRef: rank === 0 ? JOB : PERSON,
            occurredAt: at(`2026-07-0${groupIndex + 1}T00:00:00.000Z`),
            context: v2Context(rank === 0 ? 0.9 : 0.4, rank),
          }),
        ),
      ),
      [interested({ occurredAt: at("2026-07-01T12:00:00.000Z") })],
      14,
    );
    const options = {
      estimator: "snips" as const,
      artifactId: "w20260727",
      trainedAt: at("2026-07-27T00:00:00.000Z"),
      trainingWindow: { from: at("2026-06-27T00:00:00.000Z"), to: at("2026-07-27T00:00:00.000Z") },
    };
    const first = trainLearnedArtifact(dataset, options);
    const second = trainLearnedArtifact(dataset, options);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.featureRegistry).toBe("v1");
    expect(first.holdout.estimator).toBe("snips");
  });
});
