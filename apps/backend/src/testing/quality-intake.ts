import { createHash } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { enabled, runCampaign, type Model, type World } from "./quality-stateful";
import {
  stepSchema,
  smokeTrace,
  traceSchema,
  type QualityTrace,
  type QualityStep,
} from "./quality-trace";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const count = z.number().int().nonnegative();
const identitySchema = z.strictObject({
  actor: stepSchema.shape.actor,
  tool: stepSchema.shape.tool,
  contract: stepSchema.shape.contract,
});
const identity = ({ actor, tool, contract }: QualityStep) => ({ actor, tool, contract });
export const canonicalTrace = traceSchema.refine((trace) => {
  const model: Model = { saved: false, draftCreated: false };
  return trace.steps.every((step) => {
    const canonicalStep = smokeTrace(trace.sourceSha).steps.find(
      (s) => s.contract === step.contract,
    );
    if (!isDeepStrictEqual(step, canonicalStep) || !enabled(model, step)) return false;
    if (step.contract === "private-save") model.saved = true;
    if (step.contract === "draft-created") model.draftCreated = true;
    return true;
  });
}, "unsupported operation or missing prerequisite");
const decision = z.enum([
  "accepted",
  "recurred",
  "passed",
  "no_violation",
  "model_failure",
  "environment_error",
  "budget_exhausted",
  "invalid_input",
  "unreproduced",
  "different_failure",
]);
const intakeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sourceSha: sha.nullable(),
  explorationSha: sha.nullable(),
  executionSha: sha,
  discovery: z
    .enum([
      "model_stop",
      "budget_exhausted",
      "environment_error",
      "contract_violation",
      "observation_boundary",
      "invalid_model_output",
      "provider_failure",
      "authentication_failure",
      "quota",
      "child_timeout",
      "output_limit",
    ])
    .nullable(),
  discoveryCause: z
    .enum(["none", "operation_refusal", "steps", "model_starts", "time", "output", "cleanup"])
    .nullable(),
  discoveryChecks: count,
  decision,
  originalTrace: canonicalTrace.nullable(),
  trace: canonicalTrace.nullable(),
  finding: identitySchema.nullable(),
  fingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  shrink: z.enum(["not_needed", "complete", "incomplete"]),
  worlds: count,
  completedChecks: count,
  elapsedMs: z.number().nonnegative().finite(),
  cleanupFailed: z.boolean(),
});
export type Intake = z.infer<typeof intakeSchema>;
const limitsSchema = z.strictObject({
  maxWorlds: z.number().int().min(2).max(16).default(16),
  timeoutMs: z.number().int().min(1).max(180_000).default(180_000),
});
export function fingerprint(trace: QualityTrace, finding: z.infer<typeof identitySchema>) {
  const normalized = canonicalTrace.parse(trace);
  return createHash("sha256")
    .update(
      JSON.stringify({
        fixture: normalized.fixture,
        scenario: normalized.scenario,
        steps: normalized.steps,
        finding: identitySchema.parse(finding),
      }),
    )
    .digest("hex");
}
export const acceptedCase = intakeSchema.refine(
  (intakeCase) =>
    intakeCase.decision === "accepted" &&
    intakeCase.worlds >= 2 &&
    intakeCase.explorationSha !== null &&
    intakeCase.discovery !== null &&
    !intakeCase.cleanupFailed &&
    intakeCase.originalTrace !== null &&
    intakeCase.trace !== null &&
    intakeCase.finding !== null &&
    intakeCase.sourceSha === intakeCase.originalTrace.sourceSha &&
    intakeCase.sourceSha === intakeCase.trace.sourceSha &&
    intakeCase.fingerprint === fingerprint(intakeCase.trace, intakeCase.finding) &&
    isDeepStrictEqual(intakeCase.originalTrace.steps.map(identity).at(-1), intakeCase.finding) &&
    isDeepStrictEqual(intakeCase.trace.steps.map(identity).at(-1), intakeCase.finding) &&
    (() => {
      const original = intakeCase.originalTrace;
      if (!original) return false;
      let cursor = 0;
      return intakeCase.trace.steps.every((step) => {
        const index = original.steps.findIndex(
          (original, i) => i >= cursor && isDeepStrictEqual(original, step),
        );
        cursor = index + 1;
        return index >= 0;
      });
    })(),
  "not a verified case",
);
/** Bound bytes before JSON parsing; the extra byte detects an oversized growing file. */
export async function readArtifact(path: string): Promise<unknown> {
  if (!isAbsolute(path)) throw new Error("absolute input required");
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(1_048_577);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > 1_048_576) throw new Error("artifact too large");
    return JSON.parse(buffer.subarray(0, size).toString("utf8"));
  } finally {
    await file.close();
  }
}
export interface IntakeOptions {
  executionSha: string;
  createWorld(): Promise<World>;
  limits?: z.input<typeof limitsSchema>;
  initialize?(): Promise<void>;
  cleanup?(): Promise<void>;
  now?(): number;
}
/** Accepted v1 cases replay their complete original operations through the existing executor. */
export async function intake(input: unknown, options: IntakeOptions): Promise<Intake> {
  const now = options.now ?? (() => performance.now()),
    started = now();
  const limits = limitsSchema.parse(options.limits ?? {});
  const record: Intake = intakeSchema.parse({
    schemaVersion: 1,
    sourceSha: null,
    explorationSha: null,
    executionSha: options.executionSha,
    discovery: null,
    discoveryCause: null,
    discoveryChecks: 0,
    decision: "invalid_input",
    originalTrace: null,
    trace: null,
    finding: null,
    fingerprint: null,
    shrink: "not_needed",
    worlds: 0,
    completedChecks: 0,
    elapsedMs: 0,
    cleanupFailed: false,
  });
  let expected: Intake["finding"];
  try {
    const saved = acceptedCase.parse(input);
    Object.assign(record, {
      sourceSha: saved.sourceSha,
      explorationSha: saved.explorationSha,
      discovery: saved.discovery,
      discoveryCause: saved.discoveryCause,
      discoveryChecks: saved.discoveryChecks,
      originalTrace: saved.originalTrace,
      trace: saved.originalTrace,
      finding: saved.finding,
    });
    expected = saved.finding;
  } catch {
    return record;
  }
  const original = canonicalTrace.parse(record.originalTrace);
  const remaining = () => limits.timeoutMs - (now() - started);
  async function runReplay(trace: QualityTrace): Promise<Intake["decision"]> {
    const isBudgetExhausted = remaining() <= 0 || record.worlds >= limits.maxWorlds;
    if (isBudgetExhausted) return "budget_exhausted";
    const result = await runCampaign(
      { trials: 1, maxSteps: 100, maxWorlds: 1, timeoutMs: Math.max(1, Math.floor(remaining())) },
      {
        executionSha: options.executionSha,
        createWorld: async () => {
          const world = await options.createWorld();
          return {
            driver: world.driver,
            close: async () => {
              try {
                await world.close();
              } catch (error) {
                record.cleanupFailed = true;
                throw error;
              }
            },
          };
        },
        replay: trace,
      },
    );
    record.worlds += result.counts.worlds;
    record.completedChecks += result.counts.completedChecks;
    if (result.termination === "contract_violation")
      return isDeepStrictEqual(expected, result.finding) ? "recurred" : "different_failure";
    if (result.termination === "passed")
      return result.counts.completedChecks === trace.steps.length ? "passed" : "invalid_input";
    return result.termination === "invalid_trace"
      ? "invalid_input"
      : result.termination === "budget_exhausted"
        ? "budget_exhausted"
        : "environment_error";
  }
  let initialized = false;
  try {
    initialized = true;
    await options.initialize?.();
    record.decision = await runReplay(original);
    if (record.cleanupFailed) record.decision = "environment_error";
  } catch {
    record.decision = "environment_error";
  } finally {
    try {
      if (initialized) await options.cleanup?.();
    } catch {
      record.cleanupFailed = true;
      record.decision = "environment_error";
    }
    record.elapsedMs = now() - started;
  }
  return intakeSchema.parse(record);
}
/** The corpus is executable desired behavior, never an assertion that a known bug persists. */
export async function runRegression(input: unknown, options: IntakeOptions) {
  const result = await intake(acceptedCase.parse(input), options);
  if (result.decision !== "passed" || result.completedChecks !== result.originalTrace?.steps.length)
    throw new Error(`quality regression: ${result.decision}`);
  return result;
}
export async function loadCorpus(directory: string) {
  const files = (await readdir(directory)).sort();
  if (!files.length || files.some((name) => !name.endsWith(".json")))
    throw new Error("invalid corpus");
  return Promise.all(
    files.map(async (name) => acceptedCase.parse(await readArtifact(join(directory, name)))),
  );
}
