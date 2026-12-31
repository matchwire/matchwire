import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  hash,
  retrieveArtifact,
  sourceSchema,
  type ArtifactReceipt,
  type Download,
} from "@matchwire/evals/quality-artifacts";
import { readBytes } from "@matchwire/evals/quality-storage";
import { boundedConnection } from "./quality-authority-checks";
import { withdrawalCheck, withdrawalRead } from "./quality-material-checks";
import { notRetroactiveCall, ownDecisionCall } from "./quality-own-decision-checks";
import { workstateAction } from "./quality-workstate-checks";
import { privateAction } from "./quality-private-checks";
import { threadRead } from "./quality-thread-checks";
import {
  MAX_RECORD_BYTES,
  captureSupported,
  readQualityRecord,
  recordSchema,
  type QualityRecord,
  type RecordedAction,
} from "./quality-record";

import { interviewAction } from "./quality-interview-checks";
import { deliveryCheck, opensDelivery } from "./quality-delivery-checks";
import { expectedUiBody, readUiRecord, type UiRecord } from "./quality-ui-record";
import { readMixedRecord, type MixedRecord } from "./quality-mixed-record";
export type EvidenceRecord = QualityRecord | UiRecord | MixedRecord;
export const evidenceContract = z.union([
  recordSchema.shape.operations.element.shape.action.shape.checks.element,
  z.enum(["ui-message", "ui-slot-response"]),
]);
export function evidenceMetadata(record: EvidenceRecord) {
  const core = record.schemaVersion === "mixed-1" ? record.mcp : record;
  return {
    occurrence: record.schemaVersion === 2 ? record.artifactId : record.trialId,
    sourceSha: core.sourceSha,
    executionSha: core.executionSha,
    fixture: core.fixture,
    purpose: core.purpose,
    termination: record.termination,
    usage:
      record.schemaVersion === "mixed-1"
        ? record.mcp.runtime.usage
        : core.schemaVersion === 2
          ? core.runtime.usage
          : core.consumption.usage === "unknown"
            ? { kind: "unknown" as const }
            : { kind: "measured" as const, tokens: core.consumption.usage },
  };
}
type EvidenceOperation = {
  identity: unknown;
  tool: string;
  contracts: z.infer<typeof evidenceContract>[];
  checks: { id: z.infer<typeof evidenceContract>; status: "passed" | "violation" | "untested" }[];
  complete: boolean;
  expectation?: string;
};
export function evidenceOperations(record: EvidenceRecord): EvidenceOperation[] {
  if (record.schemaVersion === 2)
    return record.operations.map((op) => ({
      identity: op.action,
      tool: op.action.tool,
      contracts: op.action.checks,
      checks: op.checks.map((c) => ({ ...c, id: evidenceContract.parse(c.id) })),
      complete: op.state === "observed" && op.replayable && op.observation === op.action.expect,
      expectation: op.action.expect,
    }));
  if (record.schemaVersion === "ui-1")
    return record.operations.map((op, index) => ({
      identity: op.action,
      tool: op.action.tool,
      contracts: index === record.operations.length - 1 ? ["ui-message"] : [],
      checks:
        index === record.operations.length - 1
          ? [
              {
                id: "ui-message",
                // A completed record without a capture failed its message check.
                status: record.capture
                  ? "passed"
                  : record.termination === "completed"
                    ? "violation"
                    : "untested",
              },
            ]
          : [],
      complete: op.state === "observed" && op.replayable,
    }));
  const mcp = evidenceOperations(record.mcp),
    ui = evidenceOperations(record.ui);
  return record.order.map((entry) => {
    const op = (entry.surface === "mcp" ? mcp : ui)[entry.index];
    if (!op) throw new Error("missing-operation");
    return {
      ...op,
      identity: {
        surface: entry.surface,
        index: entry.index,
        action: op.identity,
        slot: entry.slot?.ref,
        message: entry.message?.body,
      },
      ...(entry.surface === "ui"
        ? {
            contracts: [
              ...(entry.slot ? ["ui-slot-response" as const] : []),
              ...(entry.message ? ["ui-message" as const] : []),
            ],
            checks: [
              ...(entry.slot
                ? [{ id: "ui-slot-response" as const, status: entry.slot.status }]
                : []),
              ...(entry.message
                ? [{ id: "ui-message" as const, status: entry.message.status }]
                : []),
            ],
          }
        : {}),
    };
  });
}

/**
 * Why the original alone shows that no replay of it can finish, or undefined when
 * one can. The UI and mixed replays assert a completed discovery before they create
 * a world; the MCP replay stops unmeasured at the first operation that was not
 * observed and replayable, which is untested whatever it performed before it.
 */
export function unreplayableReason(
  record: EvidenceRecord,
): "discovery-incomplete" | "operation-unobserved" | undefined {
  if (record.schemaVersion !== 2)
    return record.termination === "completed" ? undefined : "discovery-incomplete";
  return record.operations.some((op) => op.state !== "observed" || !op.replayable)
    ? "operation-unobserved"
    : undefined;
}

const id = z.number().int().positive().safe();
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const originSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("github"), artifactId: id, source: sourceSchema, digest }),
]);
export type Admission = {
  record: EvidenceRecord;
  occurrence: string;
  origin: z.infer<typeof originSchema>;
  evidence: { path: string; digest: string };
};
const binding = z.strictObject({ id, name: recordSchema.shape.run.shape.id });
/** The producer names its logical trial explicitly; no parsing names from numeric IDs. */
export const producerSchema = z.strictObject({
  version: z.literal(1),
  run: binding,
  job: binding,
  record: z.unknown(),
  trialId: z.uuid().optional(),
});

export function isInterestPersistingCall(tool: string, args: Record<string, unknown>) {
  return (
    tool === "express_interest" ||
    (tool === "propose_jobs" && Array.isArray(args.jobIds) && args.jobIds.length === 1)
  );
}

/** Whose call of what a check can be claimed on: the relay asks by this rule, and admission reads by it. */
export function supportedCheck(
  action: RecordedAction,
  check: string,
  state: Parameters<typeof opensDelivery>[0],
) {
  // A delivery claim needs the state that owns sinks and a worker, and a call that went through.
  if (deliveryCheck(check)) return action.expect !== "refusal" && opensDelivery(state);
  // A company's read is asked what it still carries only in the state that starts from a shared document.
  if (withdrawalCheck(check))
    return action.expect !== "refusal" && withdrawalRead(action.actor, action.tool, state);
  if (check === "interview-facts") return action.expect !== "refusal" && interviewAction(action);
  if (check === "workstate-patch") return workstateAction(action);
  if (check === "annotation-private") return privateAction(action);
  if (check === "refusal-no-effects") return action.expect === "refusal";
  // A call that was refused stayed in bounds by being refused; the claim is about one that was not.
  if (check === "authority-bounds")
    return action.expect !== "refusal" && boundedConnection(action.actor);
  if (action.expect === "refusal") return false;
  if (check === "own-decision-persisted") return ownDecisionCall(action.actor, action.tool);
  if (check === "disclosure-not-retroactive") return notRetroactiveCall(action.actor, action.tool);
  if (check === "thread-facts" || check === "thread-messages") {
    const read = threadRead(action);
    return !!read && (check === "thread-facts" || read.detail);
  }
  if (check === "job-owned")
    return (
      ["S1", "S2"].includes(action.actor) &&
      ["create_job_posting", "get_job_posting"].includes(action.tool)
    );
  if (check === "message-persisted")
    return ["reply_to_conversation", "reply_to_candidate"].includes(action.tool);
  return check === "interest-persisted" && isInterestPersistingCall(action.tool, action.args ?? {});
}
/** Validate claims as well as record syntax, before starting any world. */
export function readEvidence(input: QualityRecord): QualityRecord;
export function readEvidence(input: unknown): EvidenceRecord;
export function readEvidence(input: unknown): EvidenceRecord {
  const version = z
    .object({ schemaVersion: z.union([z.string(), z.number()]) })
    .parse(input).schemaVersion;
  if (version === "ui-1") return readUiRecord(input);
  if (version === "mixed-1") {
    const mixed = readMixedRecord(input);
    readEvidence(mixed.mcp);
    return mixed;
  }
  const record = readQualityRecord(input);
  for (const op of record.operations) {
    if (op.action.captures.some((c) => !captureSupported(op.action.tool, c)))
      throw new Error("unsupported-capture");
    const hasDuplicateCheck =
      new Set(op.action.checks).size !== op.action.checks.length ||
      new Set(op.checks.map((c) => c.id)).size !== op.checks.length;
    if (hasDuplicateCheck) throw new Error("duplicate-check");
    for (const [index, check] of op.checks.entries()) {
      if (check.id !== op.action.checks[index]) throw new Error("check-mismatch");
      const isUnsupportedClaim =
        check.status !== "untested" &&
        (op.state !== "observed" ||
          !op.replayable ||
          op.observation !== op.action.expect ||
          !supportedCheck(op.action, check.id, record.fixture));
      if (isUnsupportedClaim) throw new Error("unsupported-claim");
    }
  }
  return record;
}
export function admitLocal(path: string): Admission {
  const bytes = readBytes(path, MAX_RECORD_BYTES);
  const record = readEvidence(JSON.parse(bytes.toString()));
  const metadata = evidenceMetadata(record);
  if (metadata.sourceSha !== metadata.executionSha) throw new Error("not-discovery-evidence");
  return {
    record,
    occurrence: evidenceMetadata(record).occurrence,
    origin: { kind: "local" },
    evidence: { path, digest: hash(bytes) },
  };
}
/** Receipts are verified through the collector's real API boundary, never a claimed path. */
export function admitCollected(
  get: (endpoint: string) => unknown,
  download: Download,
  receipt: ArtifactReceipt,
  directory: string,
): Admission {
  const verified = retrieveArtifact(get, download, receipt, directory);
  if (verified.envelope.kind !== "quality-evidence") throw new Error("not-discovery-evidence");
  const manifest = producerSchema.parse(verified.envelope.payload);
  const record = readEvidence(manifest.record),
    source = verified.envelope.source;
  const metadata = evidenceMetadata(record);
  const hasProducerBindingMismatch =
    metadata.sourceSha !== source.sha ||
    metadata.executionSha !== source.sha ||
    manifest.run.id !== source.runId ||
    manifest.job.id !== source.jobId ||
    (record.schemaVersion === 2
      ? record.run.attempt !== source.attempt ||
        manifest.run.name !== record.run.id ||
        manifest.job.name !== record.run.job
      : manifest.trialId !== metadata.occurrence);
  if (hasProducerBindingMismatch) throw new Error("producer-binding-mismatch");
  return {
    record,
    occurrence: metadata.occurrence,
    origin: originSchema.parse({
      kind: "github",
      artifactId: receipt.id,
      source,
      digest: receipt.digest,
    }),
    evidence: { path: verified.path, digest: receipt.digest },
  };
}
export const replaySummarySchema = z.strictObject({
  sha: recordSchema.shape.executionSha,
  status: z.enum([
    "passed",
    "violation",
    "expected_refusal",
    "expected_decline",
    "model_misuse",
    "quota",
    "untested",
    "environment_error",
    "budget_stop",
    "cleanup_pending",
  ]),
  completedChecks: z.number().int().nonnegative(),
  violations: z
    .array(
      z.strictObject({
        operation: z.number().int().nonnegative(),
        contract: evidenceContract,
      }),
    )
    .max(300),
  usage: recordSchema.shape.runtime.shape.usage,
});
export type ReplaySummary = z.infer<typeof replaySummarySchema>;
export function summarizeReplay(
  original: EvidenceRecord,
  input: unknown,
  sha: string,
): ReplaySummary {
  const replay = z
    .object({
      record: z.unknown().optional(),
      cleanup: z.enum(["passed", "failed"]).optional(),
      termination: z.string().optional(),
    })
    .parse(input);
  const summary: ReplaySummary = {
    sha,
    status: "environment_error",
    completedChecks: 0,
    violations: [],
    usage: { kind: "unknown" },
  };
  if (replay.cleanup !== "passed") summary.status = "cleanup_pending";
  if (!replay.record) {
    if (replay.cleanup !== "failed")
      summary.status =
        replay.termination === "budget_stop"
          ? "budget_stop"
          : replay.termination === "quota"
            ? "quota"
            : replay.termination === "invalid_input"
              ? "model_misuse"
              : // Only the owner's entrance returns this without a record: nothing ran.
                replay.termination === "unmeasured"
                ? "untested"
                : "environment_error";
    return replaySummarySchema.parse(summary);
  }
  if (
    replay.cleanup !== "failed" &&
    ["budget_stop", "environment_error", "recording_error"].includes(replay.termination ?? "")
  ) {
    summary.status = replay.termination === "budget_stop" ? "budget_stop" : "environment_error";
    return replaySummarySchema.parse(summary);
  }
  const replayRecord = readEvidence(replay.record);
  if (original.schemaVersion !== 2 || replayRecord.schemaVersion !== 2)
    return summarizeSurfaceReplay(original, replayRecord, input, sha);
  summary.usage = replayRecord.runtime.usage;
  for (const key of ["artifactId", "sourceSha", "fixture", "run", "purpose", "purposeId"] as const)
    if (!isDeepStrictEqual(replayRecord[key], original[key]))
      throw new Error("replay-identity-mismatch");
  if (
    replayRecord.executionSha !== sha ||
    replayRecord.operations.length > original.operations.length
  )
    throw new Error("replay-revision-mismatch");
  replayRecord.operations.forEach((op, index) => {
    if (!isDeepStrictEqual(op.action, original.operations[index]?.action))
      throw new Error("replay-action-mismatch");
    for (const check of op.checks) {
      if (check.status !== "untested") summary.completedChecks++;
      if (check.status === "violation")
        summary.violations.push({
          operation: index,
          contract: recordSchema.shape.operations.element.shape.action.shape.checks.element.parse(
            check.id,
          ),
        });
    }
  });
  if (replay.cleanup !== "passed") return replaySummarySchema.parse(summary);
  const complete =
    replayRecord.operations.length === original.operations.length &&
    replayRecord.operations.every(
      (op) =>
        op.state === "observed" &&
        op.replayable &&
        op.observation === op.action.expect &&
        op.action.checks.length === op.checks.length &&
        op.checks.every((c) => c.status !== "untested"),
    );
  summary.status =
    replayRecord.termination === "invalid_input"
      ? "model_misuse"
      : replayRecord.termination === "quota"
        ? "quota"
        : replayRecord.termination === "budget_stop"
          ? "budget_stop"
          : ["environment_error", "recording_error"].includes(replayRecord.termination)
            ? "environment_error"
            : !complete || replayRecord.termination !== "completed"
              ? "untested"
              : summary.violations.length
                ? "violation"
                : replayRecord.operations.some((op) => op.action.expect === "decline")
                  ? "expected_decline"
                  : replayRecord.operations.some((op) => op.action.expect === "refusal")
                    ? "expected_refusal"
                    : summary.completedChecks > 0
                      ? "passed"
                      : "untested";
  return replaySummarySchema.parse(summary);
}

function summarizeSurfaceReplay(
  original: EvidenceRecord,
  replay: EvidenceRecord,
  input: unknown,
  sha: string,
): ReplaySummary {
  const result = z
    .object({
      cleanup: z.enum(["passed", "failed"]).optional(),
      completeOperations: z.boolean().optional(),
      checks: z
        .array(
          z.strictObject({
            operation: z.number().int().nonnegative(),
            contract: z.literal("ui-message"),
            status: z.enum(["passed", "violation", "untested"]),
          }),
        )
        .optional(),
    })
    .parse(input);
  const identity = (r: EvidenceRecord): unknown =>
    r.schemaVersion === "mixed-1"
      ? { trialId: r.trialId, mcp: identity(r.mcp), ui: identity(r.ui) }
      : r.schemaVersion === 2
        ? { artifactId: r.artifactId, run: r.run, purpose: r.purpose }
        : { trialId: r.trialId, purpose: r.purpose, manifest: r.manifest, actor: r.actor };
  if (!isDeepStrictEqual(identity(original), identity(replay)))
    throw new Error("replay-identity-mismatch");
  const before = evidenceMetadata(original),
    after = evidenceMetadata(replay);
  if (
    original.schemaVersion !== replay.schemaVersion ||
    !isDeepStrictEqual(
      { ...before, executionSha: sha, usage: null, termination: null },
      { ...after, usage: null, termination: null },
    )
  )
    throw new Error("replay-identity-mismatch");
  const wanted = evidenceOperations(original),
    actual = evidenceOperations(replay);
  if (
    actual.length > wanted.length ||
    actual.some((op, index) => !isDeepStrictEqual(op.identity, wanted[index]?.identity))
  )
    throw new Error("replay-action-mismatch");
  if (original.schemaVersion === "ui-1" && replay.schemaVersion === "ui-1") {
    // An original without a capture failed its check; the replay judges the body it typed.
    if (
      replay.capture &&
      (original.capture
        ? !isDeepStrictEqual(replay.capture, original.capture)
        : replay.capture.body !== expectedUiBody(original))
    )
      throw new Error("replay-capture-mismatch");
    for (const check of result.checks ?? []) {
      if (
        check.operation !== wanted.length - 1 ||
        !actual[check.operation] ||
        (check.status !== "untested" && !actual.every((op) => op.complete))
      )
        throw new Error("replay-check-mismatch");
    }
    if ((result.checks?.length ?? 0) > 1) throw new Error("duplicate-check");
    const last = actual.at(-1);
    if (last)
      last.checks = [{ id: "ui-message", status: result.checks?.[0]?.status ?? "untested" }];
    if (result.checks?.[0]?.status === "passed" && !replay.capture)
      throw new Error("replay-capture-mismatch");
  }
  const violations = actual.flatMap((op, operation) =>
    op.checks.filter((c) => c.status === "violation").map((c) => ({ operation, contract: c.id })),
  );
  const completedChecks = actual.reduce(
    (n, op) => n + op.checks.filter((c) => c.status !== "untested").length,
    0,
  );
  const complete =
    actual.length === wanted.length &&
    actual.every(
      (op, index) =>
        op.complete &&
        isDeepStrictEqual(op.contracts, wanted[index]?.contracts) &&
        op.checks.length === op.contracts.length &&
        op.checks.every((c) => c.status !== "untested"),
    );
  const status =
    result.cleanup !== "passed" || (replay.schemaVersion !== 2 && replay.cleanup === "failed")
      ? "cleanup_pending"
      : after.termination === "budget_stop"
        ? "budget_stop"
        : !complete ||
            !completedChecks ||
            (replay.schemaVersion === "mixed-1" && after.termination !== "completed")
          ? "untested"
          : violations.length
            ? "violation"
            : after.termination !== "completed"
              ? "untested"
              : "passed";
  return replaySummarySchema.parse({
    sha,
    status,
    completedChecks,
    violations,
    usage: after.usage,
  });
}
