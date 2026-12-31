import {
  type LearnedRankerArtifact,
  learnedRankerArtifactSchema,
  MATCH_PROPENSITY_V1,
} from "../learned";

/** A schema-valid learned-artifact fixture; overrides compose variants. */
export function artifactFixture(
  overrides: Partial<LearnedRankerArtifact> = {},
): LearnedRankerArtifact {
  return learnedRankerArtifactSchema.parse({
    artifactId: "w1",
    featureRegistry: "v1",
    weights: {
      forward: 0,
      reverse: 0,
      combined: 1,
      forwardRank: 0,
      rankingCount: 0,
      retrieverCount: 0,
      topSectionWeight: 0,
    },
    bias: 0,
    propensity: MATCH_PROPENSITY_V1,
    estimator: "snips",
    trainedAt: "2026-07-27T00:00:00.000Z",
    trainingWindow: { from: "2026-06-27T00:00:00.000Z", to: "2026-07-27T00:00:00.000Z" },
    holdout: {
      estimator: "snips",
      events: 4,
      positives: 1,
      trainedPolicyValue: 0.3,
      loggingPolicyValue: 0.25,
    },
    ...overrides,
  });
}
