import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  retrieveArtifact,
  EvidenceMismatch,
  sourceSchema,
  type ArtifactReceipt,
  type Download,
} from "./quality-artifacts";
import type { StorageLimits } from "./quality-storage";
import type { Get } from "./quality-snapshot";
import type { Entry, Receipt } from "./quality-incremental";
import { githubScopeSchema, githubDestination, ownerRef } from "./quality-github-scope";
import { githubOperationFor } from "./quality-github-writer";
const id = z.number().int().positive().safe();
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const artifactReceiptSchema = z.strictObject({
  id,
  digest,
  source: sourceSchema,
  kind: z.enum(["quality-evidence", "quality-checkpoint"]),
});
export const inventorySchema = z.strictObject({
  version: z.literal(1),
  source: sourceSchema.omit({ jobId: true }),
  jobs: z.array(id).min(1).max(100),
  evidence: z.array(artifactReceiptSchema).min(1).max(100),
  trials: z
    .array(z.strictObject({ occurrence: z.uuid(), digest, artifactId: id, jobId: id }))
    .min(1)
    .max(1000),
});
export type Inventory = z.infer<typeof inventorySchema>;
const replay = z.strictObject({
  sha: sourceSchema.shape.sha,
  completedChecks: z.number().int().positive(),
  violations: z.number().int().nonnegative(),
  status: z.enum(["passed", "violation", "expected_refusal", "expected_decline"]),
});
export const outcomeSchema = z.strictObject({
  occurrence: z.uuid(),
  digest,
  classification: z.enum([
    "bug",
    "repaired",
    "no_violation",
    "expected_refusal",
    "expected_decline",
    "model_misuse",
    "quota",
  ]),
  sourceSha: sourceSchema.shape.sha,
  mainSha: sourceSchema.shape.sha,
  replays: z.array(replay).min(2).max(4),
  disposition: z.string().min(1).max(2048),
  owner: z
    .strictObject({
      backend: z.literal("github"),
      scope: githubScopeSchema,
      issueId: z.string().min(1).max(256),
      originalReference: z.string().regex(/^github-asset:[1-9][0-9]*:[1-9][0-9]*:[1-9][0-9]*$/),
      originalDigest: digest,
      operation: digest,
    })
    .nullable(),
});
export type Outcome = z.infer<typeof outcomeSchema>;
export const manifestSchema = z.strictObject({
  version: z.literal(1),
  inventory: inventorySchema,
  outcomes: z.array(outcomeSchema).min(1).max(1000),
});
export type Manifest = z.infer<typeof manifestSchema>;
/** Completeness is supplied by the trusted producer, never inferred from one record. */
export function validateInventory(input: Inventory): Inventory {
  const inventory = inventorySchema.parse(input);
  const unique = <T>(xs: T[]) => new Set(xs).size === xs.length;
  const hasDuplicateInventory =
    !unique(inventory.jobs) ||
    !unique(inventory.evidence.map((e) => e.id)) ||
    !unique(inventory.trials.map((t) => t.occurrence));
  if (hasDuplicateInventory) throw new Error("duplicate-inventory");
  for (const e of inventory.evidence) {
    const { jobId, ...source } = e.source;
    if (
      e.kind !== "quality-evidence" ||
      !isDeepStrictEqual(source, inventory.source) ||
      !inventory.jobs.includes(jobId)
    )
      throw new Error("inventory-source-mismatch");
  }
  if (inventory.jobs.some((job) => !inventory.evidence.some((e) => e.source.jobId === job)))
    throw new Error("missing-job-evidence");
  if (inventory.evidence.some((e) => !inventory.trials.some((t) => t.artifactId === e.id)))
    throw new Error("missing-artifact-trials");
  for (const trial of inventory.trials) {
    const evidence = inventory.evidence.find((e) => e.id === trial.artifactId);
    if (!evidence || evidence.source.jobId !== trial.jobId || evidence.digest !== trial.digest)
      throw new Error("trial-evidence-mismatch");
  }
  return inventory;
}
export function outcomeManifest(input: Inventory, results: Outcome[]): Manifest {
  const inventory = validateInventory(input),
    outcomes = z.array(outcomeSchema).parse(results);
  if (new Set(outcomes.map((o) => o.occurrence)).size !== outcomes.length)
    throw new Error("duplicate-inventory");
  if (inventory.trials.length !== outcomes.length) throw new Error("incomplete-outcomes");
  const owners = outcomes.flatMap((o) => (o.owner ? [o.owner] : []));
  const selected = owners[0];
  for (const owner of owners) {
    if (
      !selected ||
      !isDeepStrictEqual(githubDestination(owner.scope), githubDestination(selected.scope)) ||
      owner.scope.repository !== inventory.source.repo
    )
      throw new Error("owner-scope-mismatch");
    const ref = ownerRef(owner.issueId, owner.scope);
    if (
      owner.scope.selection.kind === "issue" &&
      (ref.id !== owner.scope.selection.id || ref.number !== owner.scope.selection.number)
    )
      throw new Error("owner-scope-mismatch");
    if (
      !owner.originalReference.startsWith(
        `github-asset:${owner.scope.repositoryId}:${owner.scope.releaseId}:`,
      )
    )
      throw new Error("original-scope-mismatch");
  }
  for (const trial of inventory.trials) {
    const evidence = inventory.evidence.find((e) => e.id === trial.artifactId),
      outcome = outcomes.find((o) => o.occurrence === trial.occurrence);
    if (
      !evidence ||
      evidence.source.jobId !== trial.jobId ||
      evidence.digest !== trial.digest ||
      !outcome ||
      outcome.digest !== trial.digest ||
      outcome.sourceSha !== inventory.source.sha
    )
      throw new Error("trial-evidence-mismatch");
    if (
      outcome.replays[0]?.sha !== outcome.sourceSha ||
      outcome.replays.slice(1).some((r) => r.sha !== outcome.mainSha) ||
      outcome.replays.some(
        (r) => r.violations > r.completedChecks || (r.status === "violation") !== r.violations > 0,
      )
    )
      throw new Error("replay-revision-mismatch");
    if (outcome.classification === "bug") {
      if (
        outcome.owner &&
        outcome.owner.operation !==
          githubOperationFor(outcome.owner.scope, {
            occurrence: trial.occurrence,
            originalDigest: trial.digest,
          })
      )
        throw new Error("owner-operation-mismatch");
      const isBugNotDurable =
        !outcome.owner ||
        outcome.owner.originalDigest !== trial.digest ||
        !outcome.replays.slice(1).some((r) => r.violations > 0 && r.status === "violation");
      if (isBugNotDurable) throw new Error("bug-not-durable");
    } else if (outcome.owner || outcome.replays.slice(1).some((r) => r.violations))
      throw new Error("nonbug-owner-or-violation");
  }
  return manifestSchema.parse({ version: 1, inventory, outcomes });
}
/** Run-wide proof remains bound to the entire currently observed evidence set. */
export function inventoryMatches(inventory: Inventory, entry: Entry, repo: string) {
  const { source } = inventory;
  return (
    source.repo === repo &&
    source.workflow === entry.workflow &&
    source.runId === entry.runId &&
    source.attempt === entry.attempt &&
    source.sha === entry.signal?.run?.head_sha &&
    source.branch === entry.signal.run.head_branch &&
    inventory.jobs.every((j) => entry.signal?.jobs?.some((s) => s.id === j)) &&
    isDeepStrictEqual(
      inventory.evidence.map((e) => [e.id, e.digest]).sort(),
      (entry.evidence ?? []).map((e) => [e.id, e.digest]).sort(),
    )
  );
}
export function manifestReceipt(
  get: Get,
  download: Download,
  receipt: ArtifactReceipt,
  inventory: Inventory,
  directory: string,
  now?: number,
  limits?: StorageLimits,
): Receipt {
  if (receipt.kind !== "quality-checkpoint" || receipt.source.repo !== inventory.source.repo)
    throw new EvidenceMismatch("manifest-source-mismatch");
  const verified = retrieveArtifact(get, download, receipt, directory, now, limits);
  let manifest: Manifest;
  try {
    const payload = z.object({ outcomeManifest: manifestSchema }).parse(verified.envelope.payload);
    manifest = outcomeManifest(payload.outcomeManifest.inventory, payload.outcomeManifest.outcomes);
  } catch {
    throw new EvidenceMismatch("manifest-outcomes-mismatch");
  }
  if (!isDeepStrictEqual(manifest.inventory, inventory))
    throw new EvidenceMismatch("manifest-inventory-mismatch");
  const ref = `github-artifact:${receipt.id}:${receipt.digest}`;
  return {
    key: `quality:${inventory.source.repo}:${inventory.source.workflow}:${inventory.source.runId}:${inventory.source.attempt}`,
    processed: ref,
    durableEvidence: ref,
    manifest: { artifact: receipt, inventory },
  };
}
