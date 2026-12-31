import { readFileSync } from "node:fs";
import { MATCH_STAGE_ID_PATTERN } from "@matchwire/schema";
import { z } from "zod";
import { ARTIFACT_ID_PATTERN } from "./learned";

/**
 * The exposure-fairness rerank stage (ADR-0107 / ADR-0129): a deterministic
 * constrained re-rank of the DetConstSort family (Geyik et al., KDD 2019)
 * toward qualified-pool exposure proportions, OFF by default. The stage
 * consumes an operator-injected bucket mapping and aggregate targets only —
 * no protected-attribute source exists in the engine, group labels never
 * enter scores (ADR-0093), and no bucket label is ever written into capture:
 * the only observable trace is the `+fair:<policyId>` version suffix.
 */

/**
 * The operator policy file: which items belong to which bucket, the target
 * proportions over the qualified pool (ADR-0107: qualified-pool equal
 * opportunity of exposure — never population parity), and the prefix depth
 * the constraints apply to. Distribution is an env-pointed file with
 * process-restart reload — the ADR-0072 reversible layer owns no storage.
 */
export const fairnessPolicySchema = z.strictObject({
  policyId: z
    .string()
    .regex(ARTIFACT_ID_PATTERN)
    .describe("Version-grammar segment payload: stamped as `+fair:<policyId>`."),
  buckets: z
    .record(z.string().min(1), z.string().min(1))
    .describe(
      "Item ref → bucket label. Keys are the engine's returned item identities " +
        "(the job id, or the person's subject_token) — the same vocabulary the " +
        "impressions log and the audit read. Unmapped items are unconstrained.",
    ),
  targets: z
    .record(z.string().min(1), z.number().positive().max(1))
    .describe("Bucket label → qualified-pool target proportion in (0, 1]."),
  k: z.int().min(1).describe("The ranked-prefix depth the exposure constraints apply to."),
});
export type FairnessPolicy = z.infer<typeof fairnessPolicySchema>;

/**
 * A configured fairness policy could not be loaded or validated. Thrown from
 * the match call itself — serving a different ranking than configured must
 * be loud, never a silent fallback.
 */
export class FairnessPolicyError extends Error {
  override readonly name = "FairnessPolicyError";
  constructor(path: string, cause: unknown) {
    super(`fairness policy at ${path} is unreadable or invalid`, { cause });
  }
}

/** The policy file env seam (R5): unset/empty = the stage is off. */
export const FAIRNESS_POLICY_ENV = "MW_MATCH_FAIRNESS_POLICY";

let policyMemo: FairnessPolicy | null | undefined;

/** Test seam: forget the process-level policy memo (production reload = restart). */
export function resetFairnessPolicyCache(): void {
  policyMemo = undefined;
}

/**
 * Load the configured policy, memoized per process (reload = restart,
 * the ADR-0103 posture). `null` when the env is unset — the stage bypasses
 * bit-identically. A load or validation failure THROWS on every call.
 */
export function loadFairnessPolicy(): FairnessPolicy | null {
  if (policyMemo !== undefined) return policyMemo;
  const path = process.env[FAIRNESS_POLICY_ENV];
  if (path === undefined || path === "") {
    policyMemo = null;
    return policyMemo;
  }
  let policy: FairnessPolicy;
  try {
    policy = fairnessPolicySchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (cause) {
    throw new FairnessPolicyError(path, cause);
  }
  const stage = `fair:${policy.policyId}`;
  if (!MATCH_STAGE_ID_PATTERN.test(stage)) {
    throw new FairnessPolicyError(path, new Error(`stage id ${stage} violates the grammar lock`));
  }
  policyMemo = policy;
  return policyMemo;
}

function isNewlyBindingFloor(
  floor: number,
  minCounts: Map<string, number>,
  bucket: string,
  counts: Map<string, number>,
  queues: Map<string, number[]>,
) {
  return (
    floor > (minCounts.get(bucket) ?? 0) &&
    (counts.get(bucket) ?? 0) < floor &&
    (queues.get(bucket)?.length ?? 0) > 0
  );
}

/**
 * Deterministic constrained re-rank (DetConstSort family): enforce, over the
 * top-`k` prefix, the per-bucket minimum counts `floor(position × target)`
 * while repairing toward score order within feasibility.
 *
 * - `ranked` arrives best-first; within-bucket relative order is PRESERVED
 *   (each bucket's items are consumed in input order and never swap past
 *   each other).
 * - Items without a bucket, or whose bucket has no target, are
 *   unconstrained: they compete for the slots the constraints leave open,
 *   in input order.
 * - Feasibility-degrading: WHEN a constrained bucket exhausts (or targets
 *   sum below 1) the remaining slots fill by input (score) order; items
 *   beyond `k` keep input order untouched.
 * - Minimal intervention: every slot the floors leave open is filled on the
 *   spot by the best unplaced item, so an input order that already satisfies
 *   every feasibility-capped floor passes through unchanged — the stage
 *   never over-corrects past its targets.
 * - Pure and deterministic: no scores are read or changed — input POSITION
 *   is the score proxy, and every tie-break is lexical.
 */
export function fairnessRerank<T extends { id: string }>(
  ranked: readonly T[],
  buckets: ReadonlyMap<string, string>,
  targets: ReadonlyMap<string, number>,
  k: number,
): T[] {
  if (ranked.length === 0 || k <= 0) return [...ranked];
  const prefix = Math.min(k, ranked.length);

  // Per-bucket queues of input positions (ascending = better). Items outside
  // every targeted bucket carry no queue: the fill scan below serves them.
  const queues = new Map<string, number[]>();
  ranked.forEach((item, index) => {
    const bucket = buckets.get(item.id);
    if (bucket === undefined || !targets.has(bucket)) return;
    const queue = queues.get(bucket);
    if (queue === undefined) queues.set(bucket, [index]);
    else queue.push(index);
  });

  const slots: Array<{ position: number; maxIndex: number }> = [];
  const placed = new Set<number>();
  // Seat one item at the bottom, then repair toward score order within
  // feasibility — the SAME rule for floor-demanded and fill seats: a better
  // (lower input position) item bubbles up past placed items whose own
  // feasible maximum lets them sit one slot lower.
  const seat = (position: number, maxIndex: number): void => {
    placed.add(position);
    slots.push({ position, maxIndex });
    let at = slots.length - 1;
    while (at > 0) {
      const above = slots[at - 1];
      const current = slots[at];
      if (above === undefined || current === undefined) break;
      if (above.position <= current.position || above.maxIndex < at + 1) break;
      slots[at - 1] = current;
      slots[at] = above;
      at -= 1;
    }
  };

  // DetConstSort core with in-place fill: honor the floors that newly bind,
  // then close the step with slot j occupied.
  const minCounts = new Map<string, number>();
  const counts = new Map<string, number>();
  let fillFrom = 0;
  for (let j = 1; j <= prefix; j += 1) {
    const newlyBinding: string[] = [];
    for (const [bucket, target] of targets) {
      const floor = Math.floor(j * target);
      if (isNewlyBindingFloor(floor, minCounts, bucket, counts, queues)) {
        newlyBinding.push(bucket);
      }
      minCounts.set(bucket, floor);
    }
    // Best next candidate first; bucket id breaks exact position ties.
    newlyBinding.sort((a, b) => {
      const nextA = queues.get(a)?.[0] ?? Number.POSITIVE_INFINITY;
      const nextB = queues.get(b)?.[0] ?? Number.POSITIVE_INFINITY;
      return nextA - nextB || (a < b ? -1 : 1);
    });
    for (const bucket of newlyBinding) {
      if (slots.length >= prefix) break;
      const position = queues.get(bucket)?.shift();
      if (position === undefined) continue;
      seat(position, j);
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
    // The floors left slot j open: seat the best unplaced item — unmapped,
    // untargeted bucket, or a constrained bucket's surplus alike. A filler
    // carries no floor of its own (feasible maximum unbounded), but still
    // counts toward its bucket, so a satisfied floor never re-binds later.
    // The scan ascends, so the best unplaced item is also its bucket's head.
    while (slots.length < j) {
      while (placed.has(fillFrom)) fillFrom += 1;
      const item = ranked[fillFrom];
      if (item === undefined) break;
      const bucket = buckets.get(item.id);
      if (bucket !== undefined && targets.has(bucket)) {
        queues.get(bucket)?.shift();
        counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
      }
      seat(fillFrom, Number.POSITIVE_INFINITY);
    }
  }

  // The fill keeps the prefix exactly full, so what trails is the untouched
  // remainder in input order — minus any deeper item a floor pulled forward.
  const leftovers = ranked.map((_, index) => index).filter((index) => !placed.has(index));
  const order = [...slots.map((slot) => slot.position), ...leftovers];
  return order.map((index) => ranked[index]).filter((item): item is T => item !== undefined);
}
