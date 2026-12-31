import { renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { serializeTrace, stepSchema, traceSchema } from "./quality-trace";

const bound = (max: number, fallback: number) => z.number().int().min(1).max(max).default(fallback);
export const commandPathSchema = z
  .string()
  .regex(/^[A-Za-z0-9+/]*:[A-Za-z0-9+/]*$/)
  .max(1000);
export const campaignConfig = z.strictObject({
  seed: z.number().int().min(-2147483648).max(2147483647).default(1849),
  path: z
    .string()
    .regex(/^\d+(?::\d+)*$/)
    .max(1000)
    .optional(),
  commandPath: commandPathSchema.optional(),
  trials: bound(100, 20),
  maxSteps: bound(100, 20),
  maxWorlds: bound(200, 60),
  maxDiscards: bound(1000, 100),
  timeoutMs: bound(600_000, 180_000),
  cleanupMs: bound(30_000, 30_000),
});
export type CampaignConfig = z.infer<typeof campaignConfig>;
const count = z.number().int().nonnegative().safe();
const elapsed = z.number().nonnegative().finite();
const terminationSchema = z.enum([
  "running",
  "passed",
  "contract_violation",
  "environment_error",
  "invalid_trace",
  "budget_exhausted",
  "interrupted",
]);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
export const campaignRecord = z.strictObject({
  schemaVersion: z.literal(1),
  generatorVersion: z.literal("stateful-v1"),
  fastCheckVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  sourceSha: sha,
  executionSha: sha,
  config: campaignConfig,
  path: z
    .string()
    .regex(/^\d+(?::\d+)*$/)
    .max(1000)
    .nullable(),
  commandPath: commandPathSchema.nullable(),
  fixture: z.literal("quality-v1"),
  scenario: z.literal("private-save-and-draft"),
  termination: terminationSchema,
  finding: z
    .strictObject({
      actor: stepSchema.shape.actor,
      tool: stepSchema.shape.tool,
      contract: stepSchema.shape.contract,
    })
    .nullable(),
  shrink: z.enum(["not_needed", "pending", "complete", "interrupted"]),
  finalReplay: z.enum([
    "unmeasured",
    "reproduced",
    "passed",
    "different_failure",
    "environment_error",
    "invalid_trace",
    "budget_exhausted",
  ]),
  counts: z.strictObject({
    trials: count,
    discards: count,
    shrinkCandidates: count,
    worlds: count,
    generatedSteps: count,
    skippedSteps: count,
    unvisitedSteps: count,
    sentSteps: count,
    completedChecks: count,
    originalSteps: count,
    reducedSteps: count,
  }),
  elapsedMs: elapsed,
  cleanupElapsedMs: elapsed,
  cleanupStartedAtMs: elapsed.nullable(),
  originalTrace: traceSchema.nullable(),
  trace: traceSchema.nullable(),
});
export type CampaignRecord = z.infer<typeof campaignRecord>;
export function initialRecord(
  config: CampaignConfig,
  executionSha: string,
  version: string,
): CampaignRecord {
  return campaignRecord.parse({
    schemaVersion: 1,
    generatorVersion: "stateful-v1",
    fastCheckVersion: version,
    sourceSha: executionSha,
    executionSha,
    config,
    path: null,
    commandPath: null,
    fixture: "quality-v1",
    scenario: "private-save-and-draft",
    termination: "running",
    finding: null,
    shrink: "not_needed",
    finalReplay: "unmeasured",
    counts: {
      trials: 0,
      discards: 0,
      shrinkCandidates: 0,
      worlds: 0,
      generatedSteps: 0,
      skippedSteps: 0,
      unvisitedSteps: 0,
      sentSteps: 0,
      completedChecks: 0,
      originalSteps: 0,
      reducedSteps: 0,
    },
    elapsedMs: 0,
    cleanupElapsedMs: 0,
    cleanupStartedAtMs: null,
    originalTrace: null,
    trace: null,
  });
}
/** Validate before writing, including both traces through the shared persistence seam. */
export function serializeCampaign(input: unknown) {
  const record = campaignRecord.parse(input);
  for (const trace of [record.trace, record.originalTrace]) if (trace) serializeTrace(trace);
  return JSON.stringify(record, null, 2);
}
export function checkpoint(path: string, record: CampaignRecord) {
  const contents = serializeCampaign(record);
  writeFileSync(`${path}.tmp`, contents, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
