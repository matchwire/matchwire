import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  hash,
  retrieveArtifact,
  type ArtifactReceipt,
  type Download,
} from "@matchwire/evals/quality-artifacts";
import { boundedBytes } from "@matchwire/evals/quality-storage";
import {
  artifactReceiptSchema,
  inventorySchema,
  validateInventory,
  type Inventory,
} from "@matchwire/evals/quality-outcomes";
import { findingSchema } from "@matchwire/evals/quality-writer";
import { diagnosisSchema, finishDiagnosis } from "./quality-diagnosis";

const JST_OFFSET_MS = 9 * 3600_000;
const MAX_DIAGNOSIS_STARTS_PER_DAY = 3;
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const diagnosisStartSchema = z.strictObject({
  identity: z.uuid(),
  inventory: digest,
  occurrence: z.uuid(),
  digest,
  startedAt: z.iso.datetime(),
  day: z.iso.date(),
  limitMs: z.literal(1800000),
  consumedMs: z.number().int().min(0).max(1800000),
});
export type DiagnosisStart = z.infer<typeof diagnosisStartSchema>;
const diagnosisResultSchema = z.strictObject({
  start: z.uuid(),
  inventory: inventorySchema,
  diagnosis: diagnosisSchema,
  finding: findingSchema.nullable(),
  status: z.string().min(1).max(128),
  usage: z.union([z.number().int().nonnegative(), z.literal("unknown")]),
});
export type DiagnosisResult = z.infer<typeof diagnosisResultSchema>;
/**
 * One selected record in one of two forms, never both. The single form names at most one
 * trial in `selectedOccurrence` and one result in `result`: a checkpoint with no selection
 * or one selected trial. The list form names several selected trials in
 * `selectedOccurrences` and carries the results they have in `results`.
 */
export const diagnosisCheckpointSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("diagnosis"),
  starts: z.array(diagnosisStartSchema).max(100),
  selected: inventorySchema.nullable(),
  selectedOccurrence: z.uuid().optional(),
  result: diagnosisResultSchema.nullable(),
  selectedOccurrences: z.array(z.uuid()).min(1).max(100).optional(),
  results: z.array(diagnosisResultSchema).max(100).optional(),
  pending: z.array(z.string().min(1).max(128)).max(100),
  /** The last writer document of the selected record; absent in older documents. */
  restore: artifactReceiptSchema.nullable().optional(),
});
export type DiagnosisCheckpoint = z.infer<typeof diagnosisCheckpointSchema>;
export const diagnosisDay = (now: number) =>
  new Date(now + JST_OFFSET_MS).toISOString().slice(0, 10);
export const inventoryDigest = (inventory: Inventory) =>
  hash(boundedBytes(validateInventory(inventory)));
export function remainingDiagnosis(start: DiagnosisStart, now: number) {
  if (diagnosisDay(Date.parse(start.startedAt)) !== start.day) throw new Error("start-day");
  return Math.max(
    0,
    Math.min(start.limitMs - start.consumedMs, start.limitMs - (now - Date.parse(start.startedAt))),
  );
}
export function mergeStarts(checkpoints: DiagnosisCheckpoint[]) {
  const starts = new Map<string, DiagnosisStart>();
  for (const checkpoint of checkpoints)
    for (const value of checkpoint.starts) {
      const prior = starts.get(value.identity);
      const hasStartConflict =
        prior && !isDeepStrictEqual({ ...prior, consumedMs: 0 }, { ...value, consumedMs: 0 });
      if (hasStartConflict) throw new Error("start-conflict");
      starts.set(value.identity, {
        ...value,
        consumedMs: Math.max(prior?.consumedMs ?? 0, value.consumedMs),
      });
    }
  return [...starts.values()];
}
/** Legacy single-trial checkpoints are unambiguous; multiple trials require an explicit choice. */
export function selectedTrial(inventory: Inventory, occurrence?: string) {
  const trials = validateInventory(inventory).trials;
  const trial = occurrence
    ? trials.find((t) => t.occurrence === occurrence)
    : trials.length === 1
      ? trials[0]
      : undefined;
  if (!trial) throw new Error("daily-trial-selection");
  return trial;
}
type Trial = Inventory["trials"][number];
export const trialStart = (starts: DiagnosisStart[], inventory: Inventory, trial: Trial) =>
  starts.find(
    (s) =>
      s.inventory === inventoryDigest(inventory) &&
      s.occurrence === trial.occurrence &&
      s.digest === trial.digest,
  );
/** The trials a checkpoint selected, in its own order; a checkpoint mixing the two forms is refused. */
export function selectedTrials(payload: DiagnosisCheckpoint): Trial[] {
  const selected = payload.selected,
    listed = payload.selectedOccurrences;
  if (!listed !== !payload.results) throw new Error("selected-start-mismatch");
  if (listed) {
    if (
      !selected ||
      payload.selectedOccurrence ||
      payload.result ||
      new Set(listed).size !== listed.length
    )
      throw new Error("selected-start-mismatch");
    return listed.map((occurrence) => selectedTrial(selected, occurrence));
  }
  if (selected) return [selectedTrial(selected, payload.selectedOccurrence)];
  if (payload.selectedOccurrence) throw new Error("selected-start-mismatch");
  return [];
}
/**
 * Writes a checkpoint's selection: one selected trial in the single form, byte for byte
 * what a one-trial selection has always been, and several in the list form.
 */
export function selectDiagnosis(
  payload: DiagnosisCheckpoint,
  inventory: Inventory | null,
  occurrences: string[] = [],
  results: DiagnosisResult[] = [],
) {
  const [occurrence, ...others] = occurrences;
  payload.selected = inventory;
  delete payload.selectedOccurrence;
  delete payload.selectedOccurrences;
  delete payload.results;
  payload.result = null;
  if (!inventory || !occurrence) return;
  if (others.length) {
    payload.selectedOccurrences = occurrences;
    payload.results = results;
  } else {
    payload.selectedOccurrence = occurrence;
    payload.result = results[0] ?? null;
  }
}
/** Every result a checkpoint carries, whichever form it was written in. */
export const diagnosisResults = (payload: DiagnosisCheckpoint): DiagnosisResult[] =>
  payload.results ?? (payload.result ? [payload.result] : []);
export function reserveDiagnosis(
  inventory: Inventory,
  starts: DiagnosisStart[],
  complete: boolean,
  now = Date.now(),
  occurrence?: string,
) {
  const trial = selectedTrial(inventory, occurrence);
  const existing = trialStart(starts, inventory, trial);
  if (existing) return remainingDiagnosis(existing, now) > 0 ? existing : undefined;
  if (
    !complete ||
    starts.filter((s) => s.day === diagnosisDay(now)).length >= MAX_DIAGNOSIS_STARTS_PER_DAY
  )
    return;
  return diagnosisStartSchema.parse({
    identity: randomUUID(),
    inventory: inventoryDigest(inventory),
    occurrence: trial.occurrence,
    digest: trial.digest,
    startedAt: new Date(now).toISOString(),
    day: diagnosisDay(now),
    limitMs: 1800000,
    consumedMs: 0,
  });
}
export function readDiagnosisCheckpoint(
  get: Parameters<typeof retrieveArtifact>[0],
  download: Download,
  receipt: ArtifactReceipt,
  directory: string,
) {
  if (receipt.kind !== "quality-checkpoint") throw new Error("diagnosis-kind");
  return checkDiagnosisCheckpoint(
    retrieveArtifact(get, download, receipt, directory).envelope.payload,
  );
}
/** Every binding inside one checkpoint: its selection, starts and results name each other. */
export function checkDiagnosisCheckpoint(value: unknown) {
  const payload = diagnosisCheckpointSchema.parse(value);
  for (const start of payload.starts) remainingDiagnosis(start, Date.now());
  const selected = payload.selected,
    trials = selectedTrials(payload);
  if (selected && trials.some((trial) => !trialStart(payload.starts, selected, trial)))
    throw new Error("selected-start-mismatch");
  const results = diagnosisResults(payload);
  // In the list form a result answers one selected trial of the selected record, once.
  if (
    payload.results &&
    (new Set(results.map((r) => r.diagnosis.occurrence)).size !== results.length ||
      results.some(
        (r) =>
          !selected ||
          inventoryDigest(r.inventory) !== inventoryDigest(selected) ||
          !trials.some((t) => t.occurrence === r.diagnosis.occurrence),
      ))
  )
    throw new Error("diagnosis-binding");
  for (const checkpointResult of results) {
    const diagnosis = checkpointResult.diagnosis,
      trial = checkpointResult.inventory.trials.find((t) => t.occurrence === diagnosis.occurrence);
    if (
      !trial ||
      !payload.starts.some(
        (s) =>
          s.identity === checkpointResult.start &&
          trialStart([s], checkpointResult.inventory, trial),
      ) ||
      diagnosis.occurrence !== trial.occurrence ||
      diagnosis.original.digest !== trial.digest ||
      diagnosis.sourceSha !== checkpointResult.inventory.source.sha ||
      diagnosis.origin.kind !== "github" ||
      !isDeepStrictEqual(
        diagnosis.origin.source,
        checkpointResult.inventory.evidence.find((e) => e.id === trial.artifactId)?.source,
      ) ||
      diagnosis.origin.digest !== trial.digest ||
      diagnosis.attempts.some(
        (a, i) => a.result.sha !== (i === 0 ? diagnosis.sourceSha : diagnosis.mainSha),
      ) ||
      !isDeepStrictEqual(finishDiagnosis(structuredClone(diagnosis)), diagnosis) ||
      (checkpointResult.finding &&
        (checkpointResult.finding.occurrence !== diagnosis.occurrence ||
          checkpointResult.finding.originalDigest !== diagnosis.original.digest ||
          checkpointResult.finding.mainSha !== diagnosis.mainSha ||
          checkpointResult.finding.sourceSha !== diagnosis.sourceSha))
    )
      throw new Error("diagnosis-binding");
  }
  return payload;
}
