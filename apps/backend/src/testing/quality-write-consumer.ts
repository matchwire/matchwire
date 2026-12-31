import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { dailyJobs, DIAGNOSIS_JOB, WRITER_JOB } from "@matchwire/evals/quality-collection";
import { retrieveArtifact, type ArtifactReceipt } from "@matchwire/evals/quality-artifacts";
import {
  inventorySchema,
  outcomeSchema,
  type Inventory,
  type Outcome,
} from "@matchwire/evals/quality-outcomes";
import { admitCollected, unreplayableReason } from "./quality-admission";
import {
  diagnosisResults,
  readDiagnosisCheckpoint,
  type DiagnosisResult,
} from "./quality-diagnosis-checkpoint";
import { unsettledDiagnosis } from "./quality-diagnosis";
import { diagnoseRevisions } from "./quality-revisions";
import { recoverWriter, writeDiagnosed } from "./quality-write";

type Options = Parameters<typeof writeDiagnosed>[2] & {
  repository: string;
  directory: string;
  get: Parameters<typeof admitCollected>[0];
  download: Parameters<typeof admitCollected>[1];
  signal?: AbortSignal;
  /** The writer job's own source, read from its run and job; absent outside Actions. */
  publicationSource?: Pick<ArtifactReceipt["source"], "runId">;
};
/**
 * All bindings are checked before the inventory starts any mutation. One publication may
 * answer several trials. When two publications answer the same trial, the one whose
 * diagnosis job completed later is the trial's diagnosis, whatever order the caller lists
 * them in; a pair whose order cannot be read is refused. Each result names the run whose
 * diagnosis job published it.
 */
export function readWriterDiagnoses(
  inventory: Inventory,
  receipts: ArtifactReceipt[],
  options: Options,
) {
  if (new Set(receipts.map((receipt) => receipt.id)).size !== receipts.length)
    throw new Error("diagnosis-inventory-members");
  const latest = new Map<
    string,
    { result: DiagnosisResult & { runId: number }; completed?: number; id: number }
  >();
  for (const receipt of receipts) {
    const job =
      receipt.source.repo === inventory.source.repo &&
      receipt.source.branch === inventory.source.branch &&
      receipt.source.workflow === "harness-tests.yml"
        ? dailyJobs(options.get, receipt.source.runId, receipt.source.attempt).find(
            (j) => j.id === receipt.source.jobId && j.name === DIAGNOSIS_JOB,
          )
        : undefined;
    if (!job) throw new Error("diagnosis-producer-binding");
    const end = z.iso.datetime().safeParse(job.completed_at);
    const completed = end.success ? Date.parse(end.data) : undefined;
    const results = diagnosisResults(
      readDiagnosisCheckpoint(options.get, options.download, receipt, options.directory),
    );
    const isUnboundInventoryDiagnosis =
      !results.length ||
      results.some(
        (result) =>
          !isDeepStrictEqual(result.inventory, inventory) ||
          (result.finding && result.finding.repository !== options.repo),
      );
    if (isUnboundInventoryDiagnosis) throw new Error("diagnosis-inventory-binding");
    for (const result of results) {
      if (!inventory.trials.some((t) => t.occurrence === result.diagnosis.occurrence))
        throw new Error("diagnosis-inventory-members");
      const prior = latest.get(result.diagnosis.occurrence);
      if (prior && (prior.completed === undefined || completed === undefined))
        throw new Error("diagnosis-inventory-members");
      if (
        !prior ||
        Number(completed) > Number(prior.completed) ||
        (completed === prior.completed && receipt.id > prior.id)
      )
        latest.set(result.diagnosis.occurrence, {
          result: { ...result, runId: receipt.source.runId },
          completed,
          id: receipt.id,
        });
    }
  }
  return [...latest.values()].map((answer) => answer.result);
}

/**
 * The outcomes a writer publication settled for this inventory's own originals. An entry
 * naming another occurrence, digest or source is dropped, never a reason to refuse the record.
 */
export function settledOutcomes(inventory: Inventory, payload: unknown): Outcome[] {
  const saved = z
    .object({
      qualityWrite: z.object({
        inventory: inventorySchema,
        result: z.object({ outcomes: z.array(z.unknown()).optional() }).optional(),
      }),
    })
    .parse(payload).qualityWrite;
  if (!isDeepStrictEqual(saved.inventory, inventory)) throw new Error("settled-inventory-binding");
  const settled: Outcome[] = [];
  for (const entry of saved.result?.outcomes ?? []) {
    const outcome = outcomeSchema.safeParse(entry).data;
    if (
      outcome &&
      outcome.sourceSha === inventory.source.sha &&
      inventory.trials.some(
        (t) => t.occurrence === outcome.occurrence && t.digest === outcome.digest,
      ) &&
      !settled.some((o) => o.occurrence === outcome.occurrence)
    )
      settled.push(outcome);
  }
  return settled;
}

/** Settled outcomes are read only from the writer job's own publication, never from a caller. */
export function readSettledOutcomes(
  inventory: Inventory,
  receipt: ArtifactReceipt,
  options: Pick<Options, "get" | "download" | "directory">,
) {
  if (
    receipt.kind !== "quality-checkpoint" ||
    receipt.source.repo !== inventory.source.repo ||
    receipt.source.branch !== inventory.source.branch ||
    receipt.source.workflow !== "harness-tests.yml" ||
    !dailyJobs(options.get, receipt.source.runId, receipt.source.attempt).some(
      (j) => j.id === receipt.source.jobId && j.name === WRITER_JOB,
    )
  )
    throw new Error("settled-writer-binding");
  return settledOutcomes(
    inventory,
    retrieveArtifact(options.get, options.download, receipt, options.directory).envelope.payload,
  );
}

/**
 * A consumer may reuse a diagnosis, but can never reserve or execute a new replay. A diagnosis
 * its own run published is settled at the revision it read while main still holds that revision;
 * another run's diagnosis must also equal freshly fetched main outside documentation.
 */
export async function consumeDiagnosis(
  receipt: ArtifactReceipt,
  result: ReturnType<typeof readWriterDiagnoses>[number] | undefined,
  options: Omit<Options, "attribute">,
) {
  const admission = admitCollected(options.get, options.download, receipt, options.directory);
  const recovery = await recoverWriter(admission, options);
  if (!result) {
    // No turn will come for an original no replay can run: the start skips it for good.
    const unreplayable = unreplayableReason(admission.record);
    return {
      state: "pending",
      reason: unreplayable ? `original-unreplayable:${unreplayable}` : "diagnosis-missing",
    } as const;
  }
  const checked = await diagnoseRevisions(admission, {
    repository: options.repository,
    directory: options.directory,
    databaseUrl: "",
    signal: options.signal,
    budgetMs: 30000,
    existing: result.diagnosis,
    reuseOnly: true,
    sameRun: options.publicationSource?.runId === result.runId,
  });
  // An unsettled diagnosis is refused before any revision is compared, so it is not stale.
  if (!checked.reused)
    return {
      state: "pending",
      reason: unsettledDiagnosis(result.diagnosis) ? "diagnosis-incomplete" : "diagnosis-stale",
    } as const;
  const finding = result.finding;
  return writeDiagnosed(
    admission,
    checked.diagnosis,
    {
      ...options,
      attribute: async () =>
        finding
          ? { ...finding.cause, expected: finding.expected, actual: finding.actual }
          : undefined,
    },
    [],
    recovery,
  );
}
