import { evidenceMetadata, evidenceOperations } from "./quality-admission";
import { lstatSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  boundedBytes,
  loadJson,
  reserveStore,
  saveJson,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import {
  originSchema,
  evidenceContract,
  replaySummarySchema,
  type Admission,
  type ReplaySummary,
} from "./quality-admission";
import { recordSchema } from "./quality-record";
export const contractPaths = ["docs/product-canon.md", "docs/domain-conventions.md"] as const;
// Another run's diagnosis is reused only across known documentation changes. Unknown paths
// remain execution inputs.
export const relevantPaths = [
  ".",
  ":(top,exclude)docs",
  ":(top,exclude)specs",
  ":(top,exclude,glob)**/README.md",
  ":(top,exclude)CHANGELOG.md",
] as const;
const causePaths = [...contractPaths, ...relevantPaths] as const;
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const pending = z.enum([
  "none",
  "revision",
  "setup",
  "deadline",
  "incomplete",
  "cleanup",
  "storage",
]);
export const diagnosisSchema = z.strictObject({
  version: z.literal(1),
  occurrence: z.uuid(),
  origin: originSchema,
  original: z.strictObject({
    file: z
      .string()
      .max(128)
      .regex(/^[a-zA-Z0-9._-]+\.json$/),
    digest,
  }),
  sourceSha: recordSchema.shape.sourceSha,
  discoveryTermination: z.union([recordSchema.shape.termination, z.literal("incomplete")]),
  mainSha: recordSchema.shape.sourceSha.nullable(),
  resolvedMainSha: recordSchema.shape.sourceSha.nullable(),
  // Comparison policy used for this diagnosis, not a claim of causal attribution.
  recheckPaths: z.array(z.enum(causePaths)).max(causePaths.length),
  contracts: z
    .array(evidenceContract)
    .max(new Set(evidenceContract.options.flatMap((contract) => contract.options)).size)
    .refine((contracts) => new Set(contracts).size === contracts.length),
  context: z.enum(["unknown", "supplied"]),
  attempts: z
    .array(z.strictObject({ revision: z.enum(["source", "main"]), result: replaySummarySchema }))
    .max(4),
  classification: z.enum([
    "bug",
    "repaired",
    "no_violation",
    "unreproduced",
    "expected_refusal",
    "expected_decline",
    "model_misuse",
    "quota",
    "untested",
    "pending",
  ]),
  frequency: z.strictObject({
    violations: z.number().int().nonnegative(),
    attempts: z.number().int().nonnegative(),
  }),
  pending,
  recheck: z.enum(["changed_evidence_or_revision", "retry_pending"]),
  cleanupParent: z.string().min(1).max(1024).nullable(),
});
export type Diagnosis = z.infer<typeof diagnosisSchema>;
const successful = (s: ReplaySummary["status"]) =>
  ["passed", "violation", "expected_refusal", "expected_decline"].includes(s);
export function finishDiagnosis(diagnosis: Diagnosis): Diagnosis {
  const source = diagnosis.attempts.find((a) => a.revision === "source")?.result;
  const main = diagnosis.attempts
    .filter((a) => a.revision === "main" || a.result.sha === diagnosis.mainSha)
    .map((a) => a.result);
  diagnosis.frequency = {
    violations: main.filter((r) => r.violations.length > 0).length,
    attempts: main.length,
  };
  if (
    (diagnosis.pending !== "none" && diagnosis.pending !== "incomplete") ||
    !source ||
    !main.length
  )
    diagnosis.classification = "pending";
  else if (![source, ...main].every((r) => successful(r.status))) {
    const failure = [source, ...main].find((r) => !successful(r.status));
    diagnosis.classification =
      failure && ["model_misuse", "quota", "untested"].includes(failure.status)
        ? (failure.status as "model_misuse" | "quota" | "untested")
        : "pending";
    diagnosis.pending = failure?.status === "cleanup_pending" ? "cleanup" : "incomplete";
  } else if (diagnosis.pending !== "none") diagnosis.classification = "pending";
  else if (diagnosis.frequency.violations > 0) diagnosis.classification = "bug";
  else if (source.violations.length > 0) diagnosis.classification = "repaired";
  else if (main.some((r) => r.status === "expected_decline"))
    diagnosis.classification = "expected_decline";
  else if (main.some((r) => r.status === "expected_refusal"))
    diagnosis.classification = "expected_refusal";
  else diagnosis.classification = "no_violation";
  if (diagnosis.classification === "untested" && diagnosis.contracts.length === 0) {
    if (diagnosis.discoveryTermination === "quota") diagnosis.classification = "quota";
    if (diagnosis.discoveryTermination === "invalid_input")
      diagnosis.classification = "model_misuse";
  }
  diagnosis.recheck =
    diagnosis.pending === "none" ? "changed_evidence_or_revision" : "retry_pending";
  return diagnosisSchema.parse(diagnosis);
}
export function newDiagnosis(
  admission: Admission,
  originalFile: string,
  supplied: boolean,
): Diagnosis {
  return diagnosisSchema.parse({
    version: 1,
    occurrence: admission.occurrence,
    origin: admission.origin,
    original: { file: originalFile, digest: admission.evidence.digest },
    sourceSha: evidenceMetadata(admission.record).sourceSha,
    discoveryTermination: admission.record.termination,
    mainSha: null,
    resolvedMainSha: null,
    recheckPaths: [...causePaths],
    contracts: [
      ...new Set(evidenceOperations(admission.record).flatMap((op) => op.contracts)),
    ].sort(),
    context: supplied ? "supplied" : "unknown",
    attempts: [],
    classification: "pending",
    frequency: { violations: 0, attempts: 0 },
    pending: "none",
    recheck: "retry_pending",
    cleanupParent: null,
  });
}
/** A diagnosis that never reached a classification anyone may act on, at any revision. */
export function unsettledDiagnosis(input: unknown): boolean {
  const parsed = diagnosisSchema.safeParse(input);
  if (!parsed.success) return false;
  const { pending, cleanupParent, classification } = parsed.data;
  return pending !== "none" || Boolean(cleanupParent) || classification === "pending";
}
export function reusableDiagnosis(
  input: unknown,
  current: Diagnosis,
  equivalent = false,
): Diagnosis | undefined {
  const parsed = diagnosisSchema.safeParse(input);
  if (!parsed.success) return;
  const previous = parsed.data;
  if (unsettledDiagnosis(previous)) return;
  if (
    ![
      "occurrence",
      "origin",
      "original",
      "sourceSha",
      "contracts",
      "recheckPaths",
      ...(equivalent ? [] : ["mainSha"]),
    ].every((key) =>
      isDeepStrictEqual(previous[key as keyof Diagnosis], current[key as keyof Diagnosis]),
    )
  )
    return;
  if (!isDeepStrictEqual(finishDiagnosis(structuredClone(previous)), previous)) return;
  return { ...previous, resolvedMainSha: current.resolvedMainSha, context: "supplied" };
}
export function saveDiagnosis(directory: string, inputPath: string, value: Diagnosis) {
  const safe = diagnosisSchema.parse(value),
    file = `diagnosis-${safe.occurrence}-${safe.mainSha ?? safe.sourceSha}.json`;
  mkdirSync(directory, { recursive: true });
  const path = join(directory, file);
  assertDistinctOutput(inputPath, path);
  reserveStore(directory, path, boundedBytes(safe).length, STORE_BYTES);
  saveJson(path, safe);
  return path;
}
export function loadDiagnosis(path: string) {
  return diagnosisSchema.parse(loadJson(path));
}

export function assertDistinctOutput(inputPath: string, outputPath: string) {
  const existing = (p: string) => {
    try {
      return lstatSync(p);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  };
  const source = existing(inputPath),
    dest = existing(outputPath);
  if (
    resolve(inputPath) === resolve(outputPath) ||
    dest?.isSymbolicLink() ||
    (source && dest && source.dev === dest.dev && source.ino === dest.ino)
  )
    throw new Error("input-output-alias");
}

export function diagnosisRepository(remote: string, repository: string) {
  return [
    `git@github.com:${repository}.git`,
    `https://github.com/${repository}.git`,
    `https://github.com/${repository}`,
  ].includes(remote);
}
