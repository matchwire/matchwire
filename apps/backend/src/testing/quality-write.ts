import { evidenceMetadata } from "./quality-admission";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hash } from "@matchwire/evals/quality-artifacts";
import { readBytes } from "@matchwire/evals/quality-storage";
import { findingSchema, type Finding } from "@matchwire/evals/quality-writer";
import type { GitHubQualityWriter } from "@matchwire/evals/quality-github-writer";
import { admitCollected, admitLocal, type Admission } from "./quality-admission";
import {
  diagnosisSchema,
  finishDiagnosis,
  loadDiagnosis,
  type Diagnosis,
} from "./quality-diagnosis";
import { diagnoseRevisions } from "./quality-revisions";

export type ConfirmedCause = Finding["cause"] & { expected: string; actual: string };
/** Scope/cause come from the trusted caller, never a field in the discovery record. */
export async function diagnoseAndWrite(
  input:
    | Parameters<typeof admitLocal>[0]
    | {
        receipt: Parameters<typeof admitCollected>[2];
        get: Parameters<typeof admitCollected>[0];
        download: Parameters<typeof admitCollected>[1];
      },
  options: Parameters<typeof diagnoseRevisions>[1] & {
    repo: string;
    writer: Pick<GitHubQualityWriter, "inspect" | "run" | "recover">;
    attribute: (admission: Admission, diagnosis: Diagnosis) => Promise<ConfirmedCause | undefined>;
    existingPrs: (occurrence: string, cause?: string) => Promise<string[]>;
    recordPrEvidence?: (owner: string, finding: Finding) => Promise<void>;
    lookupCause?: string;
  },
) {
  const admission =
    typeof input === "string"
      ? admitLocal(input)
      : admitCollected(input.get, input.download, input.receipt, options.directory);
  if (admission.origin.kind === "github" && admission.origin.source.repo !== options.repo)
    throw new Error("repository-mismatch");
  const recovery = await recoverWriter(admission, options);
  const priorOwners = await options.writer.inspect(admission.occurrence, options.lookupCause);
  if (priorOwners.state === "pending") return priorOwners;
  const prs = await options.existingPrs(admission.occurrence, options.lookupCause);
  if (prs.length > 1) return { state: "pending", reason: "ambiguous-pr-owner" } as const;
  // Only the retained directory is consulted; a record cannot select a diagnosis file.
  mkdirSync(options.directory, { recursive: true });
  const previous = readdirSync(options.directory)
    .filter(
      (file) => file.startsWith(`diagnosis-${admission.occurrence}-`) && file.endsWith(".json"),
    )
    .flatMap((file) => {
      try {
        const diagnosis = loadDiagnosis(join(options.directory, file));
        return diagnosis.original.digest === admission.evidence.digest ? [diagnosis] : [];
      } catch {
        return [];
      }
    })
    .at(-1);
  const result = await diagnoseRevisions(admission, { ...options, existing: previous });
  return writeDiagnosed(admission, result.diagnosis, options, prs, recovery);
}

export function recoverWriter(
  admission: Admission,
  options: Pick<Parameters<typeof diagnoseAndWrite>[1], "writer" | "repo">,
): ReturnType<GitHubQualityWriter["recover"]> {
  return options.writer.recover(
    {
      occurrence: admission.occurrence,
      repository: options.repo,
      sourceSha: evidenceMetadata(admission.record).sourceSha,
      originalDigest: admission.evidence.digest,
    },
    readBytes(admission.evidence.path),
  );
}

/** Shared mutation boundary; the caller must admit bytes and validate diagnosis provenance first. */
export async function writeDiagnosed(
  admission: Admission,
  diagnosis: Diagnosis,
  options: Pick<
    Parameters<typeof diagnoseAndWrite>[1],
    "repo" | "writer" | "attribute" | "existingPrs" | "recordPrEvidence"
  > & { repository: string | { isolatedProof: true } },
  priorPrs: string[] = [],
  recovery?: Awaited<ReturnType<typeof recoverWriter>>,
) {
  const parsedDiagnosis = diagnosisSchema.parse(diagnosis);
  const isDiagnosisMismatch =
    !isDeepStrictEqual(finishDiagnosis(structuredClone(parsedDiagnosis)), parsedDiagnosis) ||
    parsedDiagnosis.original.digest !== admission.evidence.digest ||
    parsedDiagnosis.occurrence !== admission.occurrence ||
    !isDeepStrictEqual(parsedDiagnosis.origin, admission.origin) ||
    parsedDiagnosis.sourceSha !== evidenceMetadata(admission.record).sourceSha;
  if (isDiagnosisMismatch) throw new Error("diagnosis-mismatch");
  const recovered = recovery ?? (await recoverWriter(admission, options));
  if (
    parsedDiagnosis.pending !== "none" ||
    !parsedDiagnosis.mainSha ||
    parsedDiagnosis.cleanupParent
  )
    return {
      state: "pending",
      reason: "diagnosis-incomplete",
      diagnosis: parsedDiagnosis,
    } as const;
  if (parsedDiagnosis.classification !== "bug")
    return recovered.state === "pending"
      ? { ...recovered, diagnosis: parsedDiagnosis }
      : ({ state: "nonbug", diagnosis: parsedDiagnosis } as const);
  if (
    !parsedDiagnosis.attempts.some(
      (attempt) =>
        attempt.result.sha === parsedDiagnosis.mainSha &&
        attempt.result.status === "violation" &&
        attempt.result.completedChecks > 0 &&
        attempt.result.violations.length > 0,
    )
  )
    throw new Error("independent-violation-missing");
  const cause = await options.attribute(admission, parsedDiagnosis);
  if (!cause)
    return { state: "pending", reason: "cause-unconfirmed", diagnosis: parsedDiagnosis } as const;
  // Normal consumers resolve the tested revision. The isolated proof retains a local
  // revision in its authenticated payload; it cannot claim a GitHub commit.
  // The tree's own entry answers whether the path is a file; the file's bytes are never read,
  // so a checkout without that revision's blobs answers the same. The entry is matched by its
  // path as git stores it (`-z` alone never quotes one), so a path spelled any other way
  // (`./x`) is not a file here; a missing path prints nothing. A directory named by a trailing
  // slash or dot would print every child, so git is not asked.
  const entry =
    typeof options.repository !== "string" || /(^|\/)\.?$/.test(cause.path)
      ? ""
      : execFileSync(
          "git",
          ["ls-tree", "-z", "--full-tree", parsedDiagnosis.mainSha, "--", cause.path],
          {
            cwd: options.repository,
            encoding: "utf8",
            timeout: 30_000,
            maxBuffer: 8192,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
  const tab = entry.indexOf("\t");
  const isFile =
    typeof options.repository !== "string" ||
    (/^\d{6} blob [0-9a-f]+$/.test(entry.slice(0, tab)) &&
      entry.slice(tab) === `\t${cause.path}\0`);
  if (
    !isFile ||
    !parsedDiagnosis.contracts.includes(
      cause.contract as (typeof parsedDiagnosis.contracts)[number],
    )
  )
    throw new Error("cause-contract-mismatch");
  const known = await options.writer.inspect(admission.occurrence, cause.identity);
  if (known.state === "pending") return known;
  const currentPrs = await options.existingPrs(admission.occurrence, cause.identity);
  if (currentPrs.length > 1) return { state: "pending", reason: "ambiguous-pr-owner" } as const;
  if (priorPrs.some((owner) => !currentPrs.includes(owner)))
    return { state: "pending", reason: "pr-owner-changed" } as const;
  const finding = findingSchema.parse({
    version: 1,
    occurrence: admission.occurrence,
    repository: options.repo,
    originalDigest: admission.evidence.digest,
    sourceSha: parsedDiagnosis.sourceSha,
    mainSha: parsedDiagnosis.mainSha,
    expected: cause.expected,
    actual: cause.actual,
    cause: {
      identity: cause.identity,
      contract: cause.contract,
      path: cause.path,
      rationale: cause.rationale,
    },
    frequency: parsedDiagnosis.frequency,
  });
  const bytes = readBytes(admission.evidence.path);
  if (hash(bytes) !== finding.originalDigest) throw new Error("original-changed");
  // Preserve the active PR owner. A summary alone cannot acknowledge durable originals.
  if (currentPrs[0] && !known.owners.length) {
    if (options.recordPrEvidence) await options.recordPrEvidence(currentPrs[0], finding);
    return {
      state: "pending",
      reason: "existing-pr-owner",
      owner: currentPrs[0],
      diagnosis: parsedDiagnosis,
    } as const;
  }
  return { ...(await options.writer.run(finding, bytes)), diagnosis: parsedDiagnosis };
}
