import { readFileSync } from "node:fs";
import { MATCH_STAGE_ID_PATTERN } from "@matchwire/schema";
import { z } from "zod";

/**
 * The learned rerank stage (ADR-0129 §3): a deterministic logistic re-scoring
 * over the locked FEATURE REGISTRY V1, off by default. Behavioral signals
 * (interests / outcomes) never reach serving time — they shape ranking only
 * as labels in the offline trainer (`learned-train.ts`), whose output is the
 * env-pointed, Zod-gated artifact file this module loads. Reload = process
 * restart (the ADR-0103 capability posture); a malformed artifact fails the
 * match call loudly — the engine must never silently serve a different
 * ranking than the operator configured.
 */

/**
 * Feature registry v1 — the ONE ordered vocabulary both the serving stage
 * and the offline trainer compute. Every feature is a proposal-time
 * RETRIEVAL quantity (compile-visible: {@link PairSignalInput} carries no
 * interest/outcome/protected input), which is what keeps counterpart-side
 * negatives from ever moving visible rank (ADR-0084 / ADR-0129).
 */
export const FEATURE_REGISTRY_V1 = [
  /** Normalized forward retrieval score in (0, 1]. */
  "forward",
  /** Normalized reverse (counterpart-view) score; 0 when no reverse pass ran. */
  "reverse",
  /** The combined (displayed) score in (0, 1]. */
  "combined",
  /** 0-based rank when the scored window is ordered by forward score. */
  "forwardRank",
  /** Number of fused forward rankings (the normalization denominator input). */
  "rankingCount",
  /** Number of retrieval stages that ran (1 dense-only, 2 hybrid). */
  "retrieverCount",
  /** The strongest section's summed RRF contribution. */
  "topSectionWeight",
] as const;
export type FeatureNameV1 = (typeof FEATURE_REGISTRY_V1)[number];

/** One pair's feature vector over {@link FEATURE_REGISTRY_V1}. */
export type PairFeatureVector = Readonly<Record<FeatureNameV1, number>>;

/** The retrieval quantities one scored pair contributes to the registry. */
export interface PairSignalInput {
  /** Counterpart owner id (ranking identity, never scored). */
  id: string;
  /** Normalized forward score in (0, 1]. */
  forward: number;
  /** Normalized reverse score; `null` when no reverse pass covered the pair. */
  reverse: number | null;
  /** The combined (displayed) score in (0, 1]. */
  combined: number;
  /** Number of fused forward rankings. */
  rankingCount: number;
  /** Number of retrieval stages that ran. */
  retrieverCount: number;
  /** The strongest section's summed RRF contribution (0 when no evidence). */
  topSectionWeight: number;
}

/**
 * Build the registry-v1 feature vector for every pair in one scored window.
 * Deterministic and pure: `forwardRank` is the pair's 0-based position when
 * the window is ordered by forward score descending (stable — equal forward
 * scores keep the input order, which is the ranked order both at serving
 * time and in the trainer's logged groups).
 */
export function buildPairFeatures(
  pairs: readonly PairSignalInput[],
): Map<string, PairFeatureVector> {
  const byForward = [...pairs].sort((a, b) => b.forward - a.forward);
  const forwardRank = new Map(byForward.map((pair, index) => [pair.id, index]));
  return new Map(
    pairs.map((pair) => [
      pair.id,
      {
        forward: pair.forward,
        reverse: pair.reverse ?? 0,
        combined: pair.combined,
        forwardRank: forwardRank.get(pair.id) ?? 0,
        rankingCount: pair.rankingCount,
        retrieverCount: pair.retrieverCount,
        topSectionWeight: pair.topSectionWeight,
      },
    ]),
  );
}

/** The versioned position-bias curve id stamped into every artifact. */
export const MATCH_PROPENSITY_V1 = "match:propensity:v1";

/** The v1 examination propensity at a 0-based rank: `1 / log2(rank + 2)`. */
export function propensityAt(rank: number): number {
  if (!Number.isInteger(rank) || rank < 0) {
    throw new RangeError("propensityAt needs a non-negative integer rank");
  }
  return 1 / Math.log2(rank + 2);
}

/** Default label-attribution window: a positive event within this many days. */
export const MATCH_ATTRIBUTION_WINDOW_DAYS = 14;

/** `artifactId` / `policyId` payload charset — the version-grammar segment lock. */
export const ARTIFACT_ID_PATTERN = /^[a-z0-9][a-z0-9.-]*$/;

const weightsShape = Object.fromEntries(
  FEATURE_REGISTRY_V1.map((name) => [name, z.number()]),
) as Record<FeatureNameV1, z.ZodNumber>;

/** The trainer's holdout report (SNIPS policy-value estimate, ADR-0129). */
export const learnedHoldoutReportSchema = z.strictObject({
  estimator: z.literal("snips").describe("Holdout policy value is always SNIPS-estimated."),
  events: z.int().min(0).describe("Holdout impression events evaluated."),
  positives: z.int().min(0).describe("Holdout events with a positive label."),
  trainedPolicyValue: z
    .number()
    .describe("SNIPS-estimated value of ranking the holdout by the trained weights."),
  loggingPolicyValue: z
    .number()
    .describe("The logging policy's empirical value on the same holdout."),
});
export type LearnedHoldoutReport = z.infer<typeof learnedHoldoutReportSchema>;

/**
 * The learned-ranker artifact: the offline trainer's entire output and the
 * serving stage's entire input — an operator-distributed FILE, never DB
 * state (ADR-0072 keeps the reversible layer storage-free).
 */
export const learnedRankerArtifactSchema = z.strictObject({
  artifactId: z
    .string()
    .regex(ARTIFACT_ID_PATTERN)
    .describe("Version-grammar segment payload: stamped as `+learned:<artifactId>`."),
  featureRegistry: z.literal("v1").describe("The feature vocabulary the weights are over."),
  weights: z.strictObject(weightsShape).describe("One logistic weight per registry-v1 feature."),
  bias: z.number().describe("The logistic intercept."),
  propensity: z
    .literal(MATCH_PROPENSITY_V1)
    .describe("The position-bias curve the training re-weighting used."),
  estimator: z.enum(["ips", "snips"]).describe("The re-weighting estimator used for fitting."),
  trainedAt: z.iso.datetime().describe("When the trainer produced this artifact."),
  trainingWindow: z
    .strictObject({
      from: z.iso.datetime(),
      to: z.iso.datetime(),
    })
    .describe("The impressions window the training dataset was drawn from."),
  holdout: learnedHoldoutReportSchema,
});
export type LearnedRankerArtifact = z.infer<typeof learnedRankerArtifactSchema>;

/** Deterministic logistic score of one feature vector under one artifact. */
export function scoreLearned(
  features: PairFeatureVector,
  artifact: Pick<LearnedRankerArtifact, "weights" | "bias">,
): number {
  let z_ = artifact.bias;
  for (const name of FEATURE_REGISTRY_V1) {
    z_ += artifact.weights[name] * features[name];
  }
  return 1 / (1 + Math.exp(-z_));
}

/**
 * A configured learned artifact could not be loaded or validated. Thrown
 * from the match call itself: serving a different ranking than configured
 * must be loud, never a silent fallback.
 */
export class LearnedArtifactError extends Error {
  override readonly name = "LearnedArtifactError";
  constructor(path: string, cause: unknown) {
    super(`learned ranker artifact at ${path} is unreadable or invalid`, { cause });
  }
}

/** The artifact file env seam (R3): unset/empty = the stage is off. */
export const LEARNED_ARTIFACT_ENV = "MW_MATCH_LEARNED_ARTIFACT";

let artifactMemo: LearnedRankerArtifact | null | undefined;

/** Test seam: forget the process-level artifact memo (production reload = restart). */
export function resetLearnedArtifactCache(): void {
  artifactMemo = undefined;
}

/**
 * Load the configured artifact, memoized per process (ADR-0103 posture:
 * reload = restart). `null` when the env is unset — the stage is skipped
 * bit-identically. A load or validation failure THROWS on every call (it is
 * never memoized): a configured-but-broken artifact must keep failing loudly
 * rather than quietly degrade to reciprocal-only.
 */
export function loadLearnedArtifact(): LearnedRankerArtifact | null {
  if (artifactMemo !== undefined) return artifactMemo;
  const path = process.env[LEARNED_ARTIFACT_ENV];
  if (path === undefined || path === "") {
    artifactMemo = null;
    return artifactMemo;
  }
  let artifact: LearnedRankerArtifact;
  try {
    artifact = learnedRankerArtifactSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (cause) {
    throw new LearnedArtifactError(path, cause);
  }
  const stage = `learned:${artifact.artifactId}`;
  if (!MATCH_STAGE_ID_PATTERN.test(stage)) {
    throw new LearnedArtifactError(path, new Error(`stage id ${stage} violates the grammar lock`));
  }
  artifactMemo = artifact;
  return artifactMemo;
}
