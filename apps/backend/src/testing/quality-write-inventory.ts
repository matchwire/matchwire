import { evidenceMetadata, evidenceOperations } from "./quality-admission";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hash, listArtifacts, type ArtifactReceipt } from "@matchwire/evals/quality-artifacts";
import {
  boundedBytes,
  reserveStore,
  saveJson,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { findingSchema } from "@matchwire/evals/quality-writer";
import {
  validateInventory,
  outcomeManifest,
  outcomeSchema,
  type Inventory,
  type Outcome,
  type Manifest,
} from "@matchwire/evals/quality-outcomes";
import { admitCollected } from "./quality-admission";
import { diagnoseAndWrite, recoverWriter } from "./quality-write";
import {
  consumeDiagnosis,
  readSettledOutcomes,
  readWriterDiagnoses,
} from "./quality-write-consumer";

export const causeSchema = z.strictObject({
  cause: findingSchema.shape.cause,
  expected: findingSchema.shape.expected,
  actual: findingSchema.shape.actual,
});
export const causesSchema = z.record(z.uuid(), causeSchema);
type Options = Omit<Parameters<typeof diagnoseAndWrite>[1], "attribute" | "lookupCause"> & {
  get: Parameters<typeof admitCollected>[0];
  download: Parameters<typeof admitCollected>[1];
  causes?: z.infer<typeof causesSchema>;
  diagnoses?: ArtifactReceipt[];
  /** The writer job's previous publication for this inventory; only a consumer may name one. */
  settled?: ArtifactReceipt;
  /** The writer job's own source, read from its run and job; absent outside Actions. */
  publicationSource?: Pick<ArtifactReceipt["source"], "runId">;
  /** Told which part of the inventory is being read, before that part starts. */
  stage?: (name: "diagnoses" | "originals" | "settled" | "trials") => void;
};
export type InventoryResult =
  | { state: "complete"; manifest: Manifest }
  | {
      state: "pending";
      inventory: Inventory;
      outcomes: Outcome[];
      pending: { occurrence: string; reason: string }[];
    };

/**
 * One scope owner runs every admitted trial serially; callers cannot supply fabricated outcomes.
 * An outcome this writer settled in an earlier run stays settled for the same original: it is read
 * from the writer's own authenticated publication and asks for no diagnosis again.
 */
export async function writeInventory(input: Inventory, options: Options): Promise<InventoryResult> {
  options.stage?.("diagnoses");
  const inventory = validateInventory(input),
    causes = causesSchema.parse(options.causes ?? {});
  if (options.diagnoses && options.causes) throw new Error("consumer-causes-forbidden");
  if (options.settled && !options.diagnoses) throw new Error("settled-consumer-only");
  const diagnoses = options.diagnoses
    ? readWriterDiagnoses(inventory, options.diagnoses, {
        ...options,
        attribute: async () => undefined,
      })
    : undefined;
  options.stage?.("originals");
  const isInventoryScopeMismatch =
    inventory.source.repo !== options.repo ||
    Object.keys(causes).some((id) => !inventory.trials.some((t) => t.occurrence === id));
  if (isInventoryScopeMismatch) throw new Error("inventory-scope-mismatch");
  mkdirSync(options.directory, { recursive: true });
  const observed = listArtifacts(options.get, options.repo, inventory.source.runId).filter((a) =>
    a.name.startsWith(`quality-evidence-${inventory.source.runId}-${inventory.source.attempt}-`),
  );
  if (observed.some((a) => !inventory.evidence.some((e) => e.id === a.id && e.digest === a.digest)))
    throw new Error("inventory-evidence-incomplete");
  // Validate the entire declared inventory before the first external write.
  const admissions = new Map<string, ReturnType<typeof admitCollected>>();
  for (const trial of inventory.trials) {
    const receipt = inventory.evidence.find((e) => e.id === trial.artifactId);
    if (!receipt) throw new Error("missing-receipt");
    const admission = admitCollected(options.get, options.download, receipt, options.directory);
    admissions.set(trial.occurrence, admission);
    const isInventoryRecordMismatch =
      admission.occurrence !== trial.occurrence ||
      admission.evidence.digest !== trial.digest ||
      evidenceMetadata(admission.record).sourceSha !== inventory.source.sha;
    if (isInventoryRecordMismatch) throw new Error("inventory-record-mismatch");
  }
  options.stage?.("settled");
  const settled = options.settled ? readSettledOutcomes(inventory, options.settled, options) : [];
  options.stage?.("trials");
  // A settled outcome is published by every result of this run, pending ones included: a run
  // that stops on its trial must not drop what the next run restores.
  const outcomes: Outcome[] = [...settled],
    pending: { occurrence: string; reason: string }[] = [];
  const inTrialOrder = () =>
    inventory.trials.flatMap((t) => outcomes.filter((o) => o.occurrence === t.occurrence));
  const path = join(options.directory, `inventory-${hash(boundedBytes(inventory)).slice(7)}.json`);
  const persist = (value: InventoryResult) => {
    reserveStore(options.directory, path, boundedBytes(value).length, STORE_BYTES);
    saveJson(path, value);
  };
  const deadline = performance.now() + (options.budgetMs ?? 1_800_000);
  for (const trial of inventory.trials) {
    persist({
      state: "pending",
      inventory,
      outcomes,
      pending: [
        ...pending,
        ...inventory.trials
          .filter(
            (t) =>
              !outcomes.some((o) => o.occurrence === t.occurrence) &&
              !pending.some((p) => p.occurrence === t.occurrence),
          )
          .map((t) => ({ occurrence: t.occurrence, reason: "unprocessed" })),
      ],
    });
    try {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1 || options.signal?.aborted) throw new Error("inventory-deadline");
      const receipt = inventory.evidence.find((e) => e.id === trial.artifactId);
      if (!receipt) throw new Error("missing-receipt");
      if (settled.some((o) => o.occurrence === trial.occurrence)) {
        const admission = admissions.get(trial.occurrence);
        if (!admission) throw new Error("admission-missing");
        // Saved intent is still recovered; a settled outcome reserves, replays and writes nothing.
        const recovery = await recoverWriter(admission, options);
        if (recovery.state === "pending")
          pending.push({ occurrence: trial.occurrence, reason: recovery.reason });
        continue;
      }
      const cause = causes[trial.occurrence];
      const trialResult = diagnoses
        ? await consumeDiagnosis(
            receipt,
            diagnoses.find((r) => r.diagnosis.occurrence === trial.occurrence),
            options,
          )
        : await diagnoseAndWrite(
            { receipt, get: options.get, download: options.download },
            {
              ...options,
              budgetMs: remaining,
              lookupCause: cause?.cause.identity,
              attribute: async () =>
                cause
                  ? { ...cause.cause, expected: cause.expected, actual: cause.actual }
                  : undefined,
            },
          );
      if (
        !("diagnosis" in trialResult) ||
        !trialResult.diagnosis ||
        (trialResult.state !== "complete" && trialResult.state !== "nonbug")
      ) {
        pending.push({
          occurrence: trial.occurrence,
          reason: trialResult.state === "pending" ? trialResult.reason : "unconfirmed",
        });
        continue;
      }
      const diagnosis = trialResult.diagnosis,
        record = admissions.get(trial.occurrence)?.record;
      if (!record) throw new Error("admission-missing");
      const operations = evidenceOperations(record);
      const checked = operations.filter((op) =>
        op.checks.some((c) => c.status !== "untested"),
      ).length;
      outcomes.push(
        outcomeSchema.parse({
          occurrence: diagnosis.occurrence,
          digest: diagnosis.original.digest,
          classification: diagnosis.classification,
          sourceSha: diagnosis.sourceSha,
          mainSha: diagnosis.mainSha,
          replays: diagnosis.attempts.map((attempt) => ({
            sha: attempt.result.sha,
            completedChecks: attempt.result.completedChecks,
            violations: attempt.result.violations.length,
            status: attempt.result.status,
          })),
          disposition: `${diagnosis.classification}; ${diagnosis.frequency.violations}/${diagnosis.frequency.attempts} main attempts violated checked contracts; original ${operations.length} operations, ${checked} checked, ${operations.length - checked} unchecked; termination ${record.termination}`,
          owner:
            trialResult.state === "complete"
              ? {
                  issueId: trialResult.owner,
                  backend: trialResult.backend,
                  scope: trialResult.scope,
                  originalReference: trialResult.originalReference,
                  originalDigest: trialResult.digest,
                  operation: trialResult.operation,
                }
              : null,
        }),
      );
    } catch {
      pending.push({ occurrence: trial.occurrence, reason: "trial-unconfirmed" });
    }
  }
  let manifest: Manifest | undefined;
  if (!pending.length)
    try {
      manifest = outcomeManifest(inventory, inTrialOrder());
    } catch (error) {
      // A carried outcome that cannot join this run's manifest keeps the record pending, naming
      // the manifest's refusal; without one the refusal is this run's own and still throws.
      if (!settled.length) throw error;
      const refusal = error instanceof Error ? error.message.slice(0, 64) : "unknown";
      for (const o of settled)
        pending.push({ occurrence: o.occurrence, reason: `settled-outcome-mismatch:${refusal}` });
    }
  const result: InventoryResult = manifest
    ? { state: "complete", manifest }
    : { state: "pending", inventory, outcomes: inTrialOrder(), pending };
  persist(result);
  return result;
}
