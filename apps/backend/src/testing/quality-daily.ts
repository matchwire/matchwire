import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { admitCollected, type Admission } from "./quality-admission";
import {
  listArtifacts,
  retrieveArtifact,
  type Source,
  type ArtifactReceipt,
  type Download,
} from "@matchwire/evals/quality-artifacts";
import {
  catalogPurposeIdSchema,
  PURPOSE_REASONS,
  purposeReasons,
  type PurposeProducer,
} from "@matchwire/evals/quality-purposes";
import {
  CATALOG_REASON,
  dailyJobs,
  dailyProducerCensus,
  DAILY_START_JOB,
  DAILY_JOB,
  DAILY_UI_JOB,
} from "@matchwire/evals/quality-collection";
import { validateInventory, type Inventory } from "@matchwire/evals/quality-outcomes";

/** Use original producer identities, never a rerun carrier's newer execution time. */
export function inventoryStartedAt(
  get: Parameters<typeof admitCollected>[0],
  inventory: Inventory,
) {
  return Math.min(
    ...validateInventory(inventory).evidence.map(({ source }) => {
      const job = dailyJobs(get, source.runId, source.attempt).find((j) => j.id === source.jobId);
      const started = Date.parse(z.iso.datetime().parse(job?.started_at));
      const ended = Date.parse(z.iso.datetime().parse(job?.completed_at));
      if (job?.status !== "completed" || ended < started) throw new Error("original-interval");
      return started;
    }),
  );
}

/** Admit only the complete authenticated producer set for this run generation. */
export function collectDailyInventory(
  get: Parameters<typeof admitCollected>[0],
  download: Download,
  input: ArtifactReceipt | ArtifactReceipt[],
  directory: string,
  /** Receives each authenticated original by artifact id, so a caller reads it once. */
  admitted?: Map<number, Admission>,
) {
  const receipts = Array.isArray(input) ? input : [input];
  const receipt = receipts[0];
  if (!receipt) throw new Error("incomplete-daily-inventory");
  const { jobId: _jobId, ...source } = receipt.source;
  const allJobs = dailyJobs(get, source.runId, source.attempt);
  const { jobs, complete } = dailyProducerCensus(allJobs);
  const observed = listArtifacts(get, source.repo, source.runId).filter((a) =>
    a.name.startsWith(`quality-evidence-${source.runId}-${source.attempt}-`),
  );
  if (
    source.repo !== "matchwire/matchwire" ||
    source.workflow !== "harness-tests.yml" ||
    !complete ||
    receipts.length !== jobs.length ||
    observed.length !== receipts.length ||
    receipts.some(
      (r) =>
        !jobs.some((j) => j.id === r.source.jobId) ||
        !observed.some((a) => a.id === r.id && a.digest === r.digest),
    )
  )
    throw new Error("incomplete-daily-inventory");
  const trials = receipts.map((r) => {
    const admission = admitCollected(get, download, r, directory);
    admitted?.set(r.id, admission);
    return {
      occurrence: admission.occurrence,
      digest: admission.evidence.digest,
      artifactId: r.id,
      jobId: r.source.jobId,
    };
  });
  return validateInventory({
    version: 1,
    source,
    jobs: jobs.map((j) => j.id).sort((a, b) => a - b),
    evidence: [...receipts].sort((a, b) => a.id - b.id),
    trials: trials.sort((a, b) => a.artifactId - b.artifactId),
  });
}
const legacyStartSchema = z.strictObject({
  start: z.boolean(),
  day: z.iso.date(),
  selection: z.enum(["recently-changed", "least-recently-explored"]),
  purpose: z.literal("proposal"),
  reason: z.literal("single eligible purpose"),
  trialId: z.string().uuid(),
  limits: z.strictObject({
    responses: z.literal(30),
    toolCalls: z.literal(100),
    milliseconds: z.literal(1800000),
  }),
});

const trialBinding = (start: {
  trialId: string;
  purpose: string;
  trials: [{ trialId: string; purpose: string }, { trialId: string }];
}) =>
  start.trialId === start.trials[0].trialId &&
  start.purpose === start.trials[0].purpose &&
  start.trials[0].trialId !== start.trials[1].trialId;
/** A trial names any row of its producer, daily or weekly, with a reason that row may carry. */
const catalogTrial = <P extends PurposeProducer>(producer: P) =>
  z
    .strictObject({
      producer: z.literal(producer),
      trialId: z.uuid(),
      purpose: catalogPurposeIdSchema(producer),
      reason: z.enum(["sole-purpose", ...PURPOSE_REASONS]),
    })
    .refine((trial) => purposeReasons(trial.purpose).includes(trial.reason), "trial-reason");

/**
 * Version 3 draws each producer's purposes from the catalog; versions 1 and 2 stay
 * readable. The version did not move when weekly rows became reservable: every reader
 * runs at the commit of the start it reads, and a version 3 start written before them is
 * a start that names a daily row.
 */
export const startSchema = z.union([
  legacyStartSchema,
  legacyStartSchema
    .extend({
      version: z.literal(2),
      reason: z.literal("producer-specific purpose rotation"),
      trials: z.tuple([
        z.strictObject({
          producer: z.literal("mcp"),
          trialId: z.uuid(),
          purpose: z.literal("proposal"),
        }),
        z.strictObject({
          producer: z.literal("ui"),
          trialId: z.uuid(),
          purpose: z.enum(["chat", "interview"]),
        }),
      ]),
    })
    .refine(trialBinding, "start-trial-binding"),
  legacyStartSchema
    .extend({
      version: z.literal(3),
      purpose: catalogPurposeIdSchema("mcp"),
      reason: z.literal(CATALOG_REASON),
      trials: z.tuple([catalogTrial("mcp"), catalogTrial("ui")]),
    })
    .refine(trialBinding, "start-trial-binding"),
]);

/** A producer consumes the authenticated shared start; it never reserves another day. */
export function consumeDailyStart(
  get: Parameters<typeof admitCollected>[0],
  download: Download,
  receipt: ArtifactReceipt,
  source: Source,
  producer: "mcp" | "ui",
  directory: string,
) {
  const jobs = dailyJobs(get, source.runId, source.attempt);
  if (
    receipt.kind !== "quality-checkpoint" ||
    source.attempt !== 1 ||
    !isDeepStrictEqual({ ...receipt.source, jobId: source.jobId }, source) ||
    jobs.filter((j) => j.name === DAILY_START_JOB).length !== 1 ||
    !jobs.some((j) => j.id === receipt.source.jobId && j.name === DAILY_START_JOB) ||
    !jobs.some(
      (j) => j.id === source.jobId && j.name === (producer === "mcp" ? DAILY_JOB : DAILY_UI_JOB),
    )
  )
    throw new Error("daily-start-binding");
  const acquired = retrieveArtifact(get, download, receipt, directory);
  const { start } = z.object({ start: startSchema }).parse(acquired.envelope.payload);
  if (!("version" in start) || !start.start) throw new Error("daily-start-unavailable");
  const trial = start.trials.find((t) => t.producer === producer);
  if (!trial) throw new Error("daily-start-binding");
  return { path: acquired.path, start, trial };
}
