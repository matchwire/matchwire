import { z } from "zod";
import { CapacityError } from "@matchwire/evals/quality-storage";
import { GitHubPending } from "@matchwire/evals/quality-github-transport";
import { WriterFault } from "@matchwire/evals/quality-writer";
import { shapePath, type ReadFailure } from "./quality-stop-line";

/** Where the writer CLI was when an exception ended it. A stage names a place, not an order. */
export type WriterStage =
  | "invocation"
  | "source"
  | "scope"
  | "restore"
  | "checkpoint"
  | "connect"
  | "diagnoses"
  | "originals"
  | "settled"
  | "trials"
  | "result"
  | "record";

/**
 * The named checks a stopped writer may print as the one that stopped it: every fixed word
 * the ten files on the daily writer's path throw. A message outside this list prints as
 * `unlisted`: an exception's own text never reaches the log.
 */
export const WRITER_REFUSALS = [
  "admission-missing",
  "artifact-content-incomplete",
  "artifact-content-mismatch",
  "artifact-envelope-mismatch",
  "artifact-expired",
  "artifact-job-mismatch",
  "artifact-job-missing",
  "artifact-jobs-changed",
  "artifact-jobs-incomplete",
  "artifact-list-changed",
  "artifact-list-incomplete",
  "artifact-list-mismatch",
  "artifact-manifest-mismatch",
  "artifact-missing-or-mismatch",
  "artifact-not-found",
  "artifact-source-mismatch",
  "bug-not-durable",
  "check-mismatch",
  "checkpoint-scope",
  "collection-budget",
  "collection-unavailable",
  "config-repository-mismatch",
  "consumer-causes-forbidden",
  "daily-trial-selection",
  "diagnosis-binding",
  "diagnosis-inventory-binding",
  "diagnosis-inventory-members",
  "diagnosis-kind",
  "diagnosis-producer-binding",
  "duplicate-check",
  "duplicate-inventory",
  "foreign-copy",
  "foreign-original-copy",
  "foreign-store-entry",
  "history-pages-changed",
  "history-pages-incomplete",
  "incomplete-outcomes",
  "invalid-invocation",
  "inventory-deadline",
  "inventory-evidence-incomplete",
  "inventory-record-mismatch",
  "inventory-scope",
  "inventory-scope-mismatch",
  "inventory-source-mismatch",
  "manifest-inventory-mismatch",
  "manifest-outcomes-mismatch",
  "manifest-source-mismatch",
  "missing-artifact-trials",
  "missing-job-evidence",
  "missing-operation",
  "missing-receipt",
  "nonbug-owner-or-violation",
  "not-a-document",
  "not-discovery-evidence",
  "offline-codec",
  "original-scope-mismatch",
  "owner-operation-mismatch",
  "owner-scope-mismatch",
  "producer-binding-mismatch",
  "publication-binding",
  "publication-source",
  "replay-action-mismatch",
  "replay-capture-mismatch",
  "replay-check-mismatch",
  "replay-identity-mismatch",
  "replay-revision-mismatch",
  "restore-conflicting-progress",
  "restore-diagnosis",
  "restore-document-capacity",
  "restore-existing-progress-differs",
  "restore-inventory",
  "restore-inventory-binding",
  "restore-pr-scope",
  "restore-predecessors",
  "restore-receipt",
  "restore-scope",
  "restore-source",
  "restore-writer-source",
  "retention-source",
  "selected-start-mismatch",
  "settled-consumer-only",
  "settled-inventory-binding",
  "settled-writer-binding",
  "shared-unconfirmed-copy",
  "start-conflict",
  "start-day",
  "trial-evidence-mismatch",
  "unconfirmed-actor-inventory",
  "unconfirmed-new-evidence",
  "unsupported-capture",
  "unsupported-claim",
  "unverified-receipt",
  "write-input",
  "writer-config-required",
] as const;

const GITHUB_CODES = [
  "capacity",
  "credential",
  "connection",
  "download",
  "origin",
  "response",
  "upload",
];

export type WriterRead = ReadFailure & {
  operation: "metadata" | "jobs" | "artifact-api" | "other";
};
/** A `gh` read that failed after it was counted; the exception behind it is dropped. */
export class WriterReadFailed extends Error {
  constructor(readonly read: WriterRead) {
    super("read-failed");
  }
}
/** The collector's names for the reads both make; a write is `other`. */
export const readOperation = (endpoint: string, method: "GET" | "POST"): WriterRead["operation"] =>
  method === "POST"
    ? "other"
    : endpoint.includes("/jobs?")
      ? "jobs"
      : endpoint.endsWith("/zip")
        ? "artifact-api"
        : "metadata";
/** Every failed read is counted here, whoever catches it afterwards. */
export function countReads() {
  let failedReads = 0,
    lastFailedRead: WriterRead | undefined;
  return {
    failed(operation: WriterRead["operation"], failure: ReadFailure) {
      failedReads++;
      lastFailedRead = { operation, ...failure };
      return new WriterReadFailed(lastFailedRead);
    },
    report: () => ({
      failedReads,
      ...(lastFailedRead ? { lastFailedRead } : {}),
    }),
  };
}

const listed = (words: readonly string[], word: unknown) =>
  typeof word === "string" && words.includes(word) ? word : "unlisted";

/** What stopped a writer that ended in an exception, in fixed words, digits and key names only. */
export function writerStop(error: unknown) {
  if (error instanceof WriterReadFailed) return { cause: "read", read: error.read };
  if (error instanceof GitHubPending)
    return { cause: "github-writer", code: listed(GITHUB_CODES, error.code) };
  if (error instanceof WriterFault) return { cause: "writer" };
  if (error instanceof CapacityError) return { cause: "storage" };
  if (error instanceof z.ZodError) return { cause: "shape", shape: shapePath(error) };
  if (error instanceof SyntaxError) return { cause: "shape", shape: "json" };
  const { code, syscall } = (typeof error === "object" && error !== null ? error : {}) as Record<
    string,
    unknown
  >;
  if (typeof code === "string" && typeof syscall === "string")
    return {
      cause: "file",
      code: /^E[A-Z0-9_]{1,31}$/.test(code) ? code : "unlisted",
    };
  return {
    cause: "refusal",
    refusal: listed(WRITER_REFUSALS, error instanceof Error ? error.message : undefined),
  };
}
