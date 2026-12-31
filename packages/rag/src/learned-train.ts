import { createHash } from "node:crypto";
import { type AnyDb, impressions, interests, matchOutcomes } from "@matchwire/db";
import { matchExplanationCaptureSchema } from "@matchwire/schema";
import { and, asc, gte, like, lt, sql } from "drizzle-orm";
import {
  buildPairFeatures,
  type FeatureNameV1,
  FEATURE_REGISTRY_V1,
  type LearnedHoldoutReport,
  type LearnedRankerArtifact,
  learnedRankerArtifactSchema,
  MATCH_ATTRIBUTION_WINDOW_DAYS,
  MATCH_PROPENSITY_V1,
  type PairFeatureVector,
  type PairSignalInput,
  propensityAt,
  scoreLearned,
} from "./learned";

/**
 * The offline IPS/SNIPS trainer behind `pnpm --filter @matchwire/rag
 * match:train` (ADR-0129): reads the capture layer with operator credentials
 * (SELECT only — the trainer NEVER writes), joins exposure to attributable
 * positive events, re-weights by the versioned position-bias curve, and fits
 * a deterministic logistic model over feature registry v1. Everything below
 * the extraction is pure: given a fixed dataset and an injected `trainedAt`,
 * the artifact is byte-stable.
 */

/**
 * Positive label sources: the forming strong verbs — the candidate's
 * `interested` and the employer's proposal (`offered`; rows written as
 * `interested` on the employer direction before the vocabulary landed read
 * the same) — and the positive outcomes.
 */
const POSITIVE_INTEREST_KINDS: ReadonlySet<string> = new Set(["interested", "offered"]);
const POSITIVE_OUTCOME_KINDS = new Set(["mutual_interest", "agreed", "hired"]);

/** One labeled, feature-resolved exposure event. */
export interface TrainingEvent {
  features: PairFeatureVector;
  label: 0 | 1;
  /** The logged 0-based rank — the propensity curve's input. */
  rank: number;
  /** The logged ranked-list identity (holdout split + OPE grouping key). */
  groupKey: string;
}

export interface TrainingDataset {
  events: TrainingEvent[];
  /** Distinct logged ranked lists contributing events. */
  groups: number;
  /** Impression rows skipped for lacking a v2 (reciprocal) explanation. */
  skipped: number;
}

/** A row already reduced to what labeling and featurization need. */
export interface CapturedExposure {
  organizationId: string;
  viewerToken: string;
  itemKind: "person" | "job";
  itemRef: string;
  rank: number;
  setHash: string;
  occurredAt: Date;
  context: unknown;
}

/** A positive-candidate event from `interests` / `match_outcomes`. */
export interface CapturedSignal {
  organizationId: string;
  table: "interests" | "match_outcomes";
  direction?: "person_to_job" | "job_to_person";
  actorToken?: string;
  personToken: string;
  jobId?: string;
  kind: string;
  occurredAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Label one exposure against the signal index: positive iff an attributable
 * positive event matches the impression's viewer↔actor and itemRef within
 * `windowDays` strictly after the exposure — every positive label is viewer-
 * and item-consistent with its impression. The join is per side: a shown JOB
 * labels from the viewer person's `person_to_job` `interested` or a
 * pair-exact positive outcome (viewer person, shown job); a shown PERSON
 * labels ONLY from the acting staff viewer's `job_to_person` `offered` (or
 * `interested`, on rows older than that verb).
 * Outcomes never label person impressions: impression rows carry no source
 * job, so the (person, job) outcome pair is structurally un-joinable, and an
 * org-wide person proxy would mark every viewer's impression of an in-demand
 * person — label noise, not pair fit. Weak verbs (`saved` / `dismissed`),
 * negatives, wrong directions, and out-of-window events never label.
 */
export function labelExposure(
  exposure: CapturedExposure,
  index: SignalIndex,
  windowDays: number,
): 0 | 1 {
  const from = exposure.occurredAt.getTime();
  const to = from + windowDays * DAY_MS;
  const within = (times: readonly number[] | undefined): boolean =>
    times?.some((time) => time > from && time <= to) === true;
  if (exposure.itemKind === "job") {
    return within(
      index.interestTimes.get(
        interestKey(
          exposure.organizationId,
          "person_to_job",
          exposure.viewerToken,
          exposure.itemRef,
        ),
      ),
    ) ||
      within(
        index.outcomePairTimes.get(
          pairKey(exposure.organizationId, exposure.viewerToken, exposure.itemRef),
        ),
      )
      ? 1
      : 0;
  }
  return within(
    index.interestTimes.get(
      interestKey(exposure.organizationId, "job_to_person", exposure.viewerToken, exposure.itemRef),
    ),
  )
    ? 1
    : 0;
}

/**
 * Time indexes over the positive signals. Outcomes key by (person, job) pair
 * only — they join job impressions solely; person impressions carry no
 * source job to pair on (see {@link labelExposure}).
 */
export interface SignalIndex {
  /** `org|direction|viewerOrActor|counterRef` → positive interest times. */
  interestTimes: Map<string, number[]>;
  /** `org|personToken|jobId` → positive outcome times (job-impression join). */
  outcomePairTimes: Map<string, number[]>;
}

function interestKey(
  organizationId: string,
  direction: "person_to_job" | "job_to_person",
  viewerToken: string,
  itemRef: string,
): string {
  return `${organizationId}|${direction}|${viewerToken}|${itemRef}`;
}
function pairKey(organizationId: string, personToken: string, jobId: string): string {
  return `${organizationId}|${personToken}|${jobId}`;
}

/** Fold raw positive signals into the lookup index (pure). */
export function buildSignalIndex(signals: readonly CapturedSignal[]): SignalIndex {
  const index: SignalIndex = {
    interestTimes: new Map(),
    outcomePairTimes: new Map(),
  };
  const push = (map: Map<string, number[]>, key: string, time: number) => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [time]);
    else list.push(time);
  };
  for (const signal of signals) {
    const time = signal.occurredAt.getTime();
    if (signal.table === "interests") {
      if (!POSITIVE_INTEREST_KINDS.has(signal.kind)) continue;
      if (signal.direction === "person_to_job" && signal.jobId !== undefined) {
        // The candidate acted on a shown job: viewer = the acting person.
        push(
          index.interestTimes,
          interestKey(signal.organizationId, "person_to_job", signal.personToken, signal.jobId),
          time,
        );
      } else if (signal.direction === "job_to_person" && signal.actorToken !== undefined) {
        // Staff acted on a shown person: viewer = the acting staff member.
        push(
          index.interestTimes,
          interestKey(
            signal.organizationId,
            "job_to_person",
            signal.actorToken,
            signal.personToken,
          ),
          time,
        );
      }
      continue;
    }
    if (!POSITIVE_OUTCOME_KINDS.has(signal.kind)) continue;
    if (signal.jobId !== undefined) {
      push(
        index.outcomePairTimes,
        pairKey(signal.organizationId, signal.personToken, signal.jobId),
        time,
      );
    }
  }
  return index;
}

/**
 * Fold captured exposures + signals into the labeled, feature-resolved
 * dataset (pure). Rows without a version-2 (reciprocal) explanation are
 * skipped — pre-promotion rows carry no serving features. Groups are the
 * logged ranked lists `(viewer_token, set_hash, occurred_at)`; features are
 * rebuilt per group through the SAME {@link buildPairFeatures} the serving
 * stage uses (member order = logged rank order).
 */
export function buildTrainingDataset(
  exposures: readonly CapturedExposure[],
  signals: readonly CapturedSignal[],
  windowDays: number = MATCH_ATTRIBUTION_WINDOW_DAYS,
): TrainingDataset {
  const index = buildSignalIndex(signals);
  const groups = new Map<string, Array<CapturedExposure & { signal: PairSignalInput }>>();
  let skipped = 0;
  for (const exposure of exposures) {
    const explanation = (exposure.context as { explanation?: unknown } | null)?.explanation;
    const parsed = matchExplanationCaptureSchema.safeParse(explanation);
    const hasNoReciprocalExplanation =
      !parsed.success || parsed.data.formatVersion !== 2 || parsed.data.reciprocal === undefined;
    if (hasNoReciprocalExplanation) {
      skipped += 1;
      continue;
    }
    const capture = parsed.data;
    const reciprocal = capture.reciprocal;
    if (reciprocal === undefined) {
      skipped += 1;
      continue;
    }
    const groupKey = `${exposure.viewerToken}|${exposure.setHash}|${exposure.occurredAt.toISOString()}`;
    const member = {
      ...exposure,
      signal: {
        id: `${groupKey}#${exposure.rank}`,
        forward: reciprocal.forward,
        reverse: reciprocal.reverse,
        combined: reciprocal.combined,
        rankingCount: capture.rankingCount,
        retrieverCount: capture.retrievers.length,
        topSectionWeight: capture.sections[0]?.weight ?? 0,
      } satisfies PairSignalInput,
    };
    const list = groups.get(groupKey);
    if (list === undefined) groups.set(groupKey, [member]);
    else list.push(member);
  }

  const events: TrainingEvent[] = [];
  for (const [groupKey, members] of groups) {
    members.sort((a, b) => a.rank - b.rank);
    const features = buildPairFeatures(members.map((member) => member.signal));
    for (const member of members) {
      const vector = features.get(member.signal.id);
      if (vector === undefined) continue;
      events.push({
        features: vector,
        label: labelExposure(member, index, windowDays),
        rank: member.rank,
        groupKey,
      });
    }
  }
  return { events, groups: groups.size, skipped };
}

/** Deterministic full-batch gradient-descent parameters (no RNG anywhere). */
export const LEARNED_FIT_ITERATIONS = 400;
export const LEARNED_FIT_STEP = 0.5;

export interface FitOptions {
  estimator: "ips" | "snips";
  iterations?: number;
  step?: number;
}

/**
 * Fit the registry-v1 logistic weights by deterministic full-batch gradient
 * descent from a zero initialization. Events are re-weighted by inverse
 * propensity (`1 / propensityAt(rank)`); the IPS estimator normalizes the
 * gradient by the event count, SNIPS by the summed importance weights
 * (self-normalized). Fixed iterations and step, no randomness: the same
 * dataset always yields the same weights.
 */
export function fitLearnedWeights(
  events: readonly TrainingEvent[],
  options: FitOptions,
): { weights: Record<FeatureNameV1, number>; bias: number } {
  const iterations = options.iterations ?? LEARNED_FIT_ITERATIONS;
  const step = options.step ?? LEARNED_FIT_STEP;
  const weights = Object.fromEntries(FEATURE_REGISTRY_V1.map((name) => [name, 0])) as Record<
    FeatureNameV1,
    number
  >;
  let bias = 0;
  if (events.length === 0) return { weights, bias };
  const importance = events.map((event) => 1 / propensityAt(event.rank));
  const denominator =
    options.estimator === "snips"
      ? importance.reduce((sum, weight) => sum + weight, 0)
      : events.length;
  if (denominator === 0) return { weights, bias };

  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const weightGradient = Object.fromEntries(
      FEATURE_REGISTRY_V1.map((name) => [name, 0]),
    ) as Record<FeatureNameV1, number>;
    let biasGradient = 0;
    events.forEach((event, index) => {
      const score = scoreLearned(event.features, { weights, bias });
      const error = (importance[index] ?? 0) * (score - event.label);
      biasGradient += error;
      for (const name of FEATURE_REGISTRY_V1) {
        weightGradient[name] += error * event.features[name];
      }
    });
    bias -= (step * biasGradient) / denominator;
    for (const name of FEATURE_REGISTRY_V1) {
      weights[name] -= (step * weightGradient[name]) / denominator;
    }
  }
  return { weights, bias };
}

/**
 * Deterministic holdout split on the GROUP key (whole ranked lists stay on
 * one side): sha256 parity, no RNG. Roughly half the groups land in each
 * split regardless of insertion order.
 */
export function splitByGroup(events: readonly TrainingEvent[]): {
  train: TrainingEvent[];
  holdout: TrainingEvent[];
} {
  const train: TrainingEvent[] = [];
  const holdout: TrainingEvent[] = [];
  const parity = new Map<string, boolean>();
  for (const event of events) {
    let isHoldout = parity.get(event.groupKey);
    if (isHoldout === undefined) {
      const digest = createHash("sha256").update(event.groupKey).digest();
      const digestParity = (digest[0] ?? 0) & 1;
      isHoldout = digestParity === 1;
      parity.set(event.groupKey, isHoldout);
    }
    (isHoldout ? holdout : train).push(event);
  }
  return { train, holdout };
}

/**
 * SNIPS policy-value estimate of the trained weights on held-out logged
 * data, under the position-based examination model: each group is re-ranked
 * by the trained score (stable), each event's importance ratio is
 * `propensity(newRank) / propensity(loggedRank)`, and the self-normalized
 * value is compared against the logging policy's empirical positive rate.
 */
export function estimateHoldoutValue(
  events: readonly TrainingEvent[],
  artifact: Pick<LearnedRankerArtifact, "weights" | "bias">,
): LearnedHoldoutReport {
  const groups = new Map<string, TrainingEvent[]>();
  for (const event of events) {
    const list = groups.get(event.groupKey);
    if (list === undefined) groups.set(event.groupKey, [event]);
    else list.push(event);
  }
  let ratioSum = 0;
  let ratioValueSum = 0;
  let positives = 0;
  for (const members of groups.values()) {
    const reranked = [...members]
      .map((event, index) => ({ event, index, value: scoreLearned(event.features, artifact) }))
      .sort((a, b) => b.value - a.value || a.index - b.index);
    reranked.forEach(({ event }, newRank) => {
      const ratio = propensityAt(newRank) / propensityAt(event.rank);
      ratioSum += ratio;
      ratioValueSum += ratio * event.label;
      positives += event.label;
    });
  }
  return {
    estimator: "snips",
    events: events.length,
    positives,
    trainedPolicyValue: ratioSum === 0 ? 0 : ratioValueSum / ratioSum,
    loggingPolicyValue: events.length === 0 ? 0 : positives / events.length,
  };
}

export interface TrainArtifactOptions {
  estimator: "ips" | "snips";
  artifactId: string;
  trainedAt: Date;
  trainingWindow: { from: Date; to: Date };
  iterations?: number;
  step?: number;
}

/**
 * The pure trainer: dataset in, schema-valid artifact out. The holdout split
 * and fit are deterministic, so a fixed dataset plus an injected `trainedAt`
 * yields a byte-stable artifact.
 */
export function trainLearnedArtifact(
  dataset: TrainingDataset,
  options: TrainArtifactOptions,
): LearnedRankerArtifact {
  const { train, holdout } = splitByGroup(dataset.events);
  const fitted = fitLearnedWeights(train, {
    estimator: options.estimator,
    ...(options.iterations !== undefined && { iterations: options.iterations }),
    ...(options.step !== undefined && { step: options.step }),
  });
  const report = estimateHoldoutValue(holdout, fitted);
  return learnedRankerArtifactSchema.parse({
    artifactId: options.artifactId,
    featureRegistry: "v1",
    weights: fitted.weights,
    bias: fitted.bias,
    propensity: MATCH_PROPENSITY_V1,
    estimator: options.estimator,
    trainedAt: options.trainedAt.toISOString(),
    trainingWindow: {
      from: options.trainingWindow.from.toISOString(),
      to: options.trainingWindow.to.toISOString(),
    },
    holdout: report,
  });
}

/**
 * Read the training window's exposures and positive signals (SELECT only;
 * the trainer never writes). Platform-scope: no organization filter — the
 * label join stays organization-consistent through the signal index keys.
 * Only match-family exposures (`ranker_version LIKE 'match:%'`) train the
 * match ranker; label signals are read through `windowDays` past `to` so
 * tail exposures get their full attribution window.
 */
export async function readCaptureWindow(
  db: AnyDb,
  window: { from: Date; to: Date },
  windowDays: number,
): Promise<{ exposures: CapturedExposure[]; signals: CapturedSignal[] }> {
  const signalHorizon = new Date(window.to.getTime() + windowDays * DAY_MS);
  const impressionRows = await db
    .select({
      organizationId: impressions.organizationId,
      viewerToken: impressions.viewerToken,
      itemKind: impressions.itemKind,
      itemRef: impressions.itemRef,
      rank: impressions.rank,
      setHash: impressions.setHash,
      occurredAt: impressions.occurredAt,
      context: impressions.context,
    })
    .from(impressions)
    .where(
      and(
        gte(impressions.occurredAt, window.from),
        lt(impressions.occurredAt, window.to),
        like(impressions.rankerVersion, "match:%"),
      ),
    )
    .orderBy(
      asc(impressions.occurredAt),
      asc(impressions.viewerToken),
      asc(impressions.setHash),
      asc(impressions.rank),
      asc(sql`${impressions.id}`),
    );
  const interestRows = await db
    .select({
      organizationId: interests.organizationId,
      direction: interests.direction,
      actorToken: interests.actorToken,
      personToken: interests.personToken,
      jobId: interests.jobId,
      kind: interests.kind,
      occurredAt: interests.occurredAt,
    })
    .from(interests)
    .where(and(gte(interests.occurredAt, window.from), lt(interests.occurredAt, signalHorizon)));
  const outcomeRows = await db
    .select({
      organizationId: matchOutcomes.organizationId,
      personToken: matchOutcomes.personToken,
      jobId: matchOutcomes.jobId,
      kind: matchOutcomes.kind,
      occurredAt: matchOutcomes.occurredAt,
    })
    .from(matchOutcomes)
    .where(
      and(gte(matchOutcomes.occurredAt, window.from), lt(matchOutcomes.occurredAt, signalHorizon)),
    );
  return {
    exposures: impressionRows.map((row) => ({ ...row })),
    signals: [
      ...interestRows.map(
        (row): CapturedSignal => ({
          organizationId: row.organizationId,
          table: "interests",
          direction: row.direction,
          actorToken: row.actorToken,
          personToken: row.personToken,
          jobId: row.jobId,
          kind: row.kind,
          occurredAt: row.occurredAt,
        }),
      ),
      // A signal is a (person, job) fact: an outcome on the agreed terms
      // names no job and teaches nothing here (ADR-0229).
      ...outcomeRows.flatMap((row): CapturedSignal[] =>
        row.jobId === null
          ? []
          : [
              {
                organizationId: row.organizationId,
                table: "match_outcomes",
                personToken: row.personToken,
                jobId: row.jobId,
                kind: row.kind,
                occurredAt: row.occurredAt,
              },
            ],
      ),
    ],
  };
}
