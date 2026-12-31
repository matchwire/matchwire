import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sourceSchema, retrieveArtifact, type Source, type Download } from "./quality-artifacts";
import { artifactReceiptSchema } from "./quality-outcomes";
import { runSchema, jobSchema, type Get } from "./quality-snapshot";
import { readRunRange } from "./quality-run-reader";
import {
  dailyBranch,
  dailyJobs,
  dailyMode,
  DAILY_JOB,
  DAILY_START_JOB,
  DIAGNOSIS_JOB,
  RECOVERY_JOB,
} from "./quality-daily";
import { restoredExplored } from "./quality-purposes";

export const ADMISSION_RECEIPT_STEP = "Record daily admission receipt";
const job = jobSchema
  .pick({ id: true, run_id: true, run_attempt: true, name: true, status: true, conclusion: true })
  .strict();
const entry = z.strictObject({ run: runSchema.strict(), jobs: z.array(job).optional() });
const missingEvidence = z.strictObject({
  source: sourceSchema,
  entry,
  contradicted: z.literal(true).optional(),
});
type Evidence = z.infer<typeof missingEvidence>;
export const dailyAdmissionSchema = z
  .strictObject({
    version: z.literal(1),
    source: sourceSchema,
    observedAt: z.iso.datetime(),
    scope: z.strictObject({
      repo: z.literal("matchwire/matchwire"),
      branch: dailyBranch,
      workflow: z.literal("harness-tests.yml"),
      events: z.array(z.enum(["schedule", "workflow_dispatch"])),
    }),
    ranges: z.array(
      z.strictObject({
        event: z.enum(["schedule", "workflow_dispatch"]),
        workflow: z.literal("harness-tests.yml"),
        from: z.iso.datetime(),
        to: z.iso.datetime(),
        complete: z.boolean(),
      }),
    ),
    entries: z.array(entry),
    missing: z.array(z.number().int().positive().safe()),
    missingEvidence: z.array(missingEvidence).optional(),
  })
  .superRefine((value, ctx) => {
    const ids = value.entries.map((e) => e.run.id);
    const scope = value.scope;
    const evidence = value.missingEvidence ?? [];
    const proofIds = evidence.map((e) => e.entry.run.id);
    if (
      new Set(ids).size !== ids.length ||
      new Set(value.missing).size !== value.missing.length ||
      new Set(proofIds).size !== proofIds.length ||
      evidence.some(
        ({ source, entry }) =>
          !value.missing.includes(entry.run.id) ||
          source.repo !== scope.repo ||
          source.branch !== scope.branch ||
          source.workflow !== scope.workflow,
      ) ||
      value.source.repo !== scope.repo ||
      value.source.branch !== scope.branch ||
      value.source.workflow !== scope.workflow ||
      !isDeepStrictEqual(
        scope.events,
        scope.branch === "main" ? ["workflow_dispatch", "schedule"] : ["workflow_dispatch"],
      ) ||
      [...value.entries, ...evidence.map((e) => e.entry)].some(
        ({ run, jobs }) =>
          run.head_branch !== scope.branch ||
          run.path !== `.github/workflows/${scope.workflow}` ||
          !scope.events.includes(run.event as "schedule") ||
          (jobs &&
            (new Set(jobs.map((j) => j.id)).size !== jobs.length ||
              jobs.some((j) => j.run_id !== run.id || j.run_attempt !== 1))),
      )
    )
      ctx.addIssue({ code: "custom", message: "admission-binding" });
  });
export type DailyAdmission = z.infer<typeof dailyAdmissionSchema>;
export function admissionListing(get: Get, source: Source, now: number) {
  const scope: DailyAdmission["scope"] = {
    repo: "matchwire/matchwire",
    branch: dailyBranch.parse(source.branch),
    workflow: "harness-tests.yml",
    events: source.branch === "main" ? ["workflow_dispatch", "schedule"] : ["workflow_dispatch"],
  };
  const entries: DailyAdmission["entries"] = [],
    ranges: DailyAdmission["ranges"] = [];
  for (const event of scope.events) {
    const result = readRunRange(get, { ...scope, event }, 0, Math.floor(now / 1000));
    ranges.push(...result.ranges.map((r) => ({ ...r, workflow: scope.workflow, event })));
    for (const run of result.runs) {
      if (entries.some((e) => e.run.id === run.id)) throw new Error("admission-duplicate");
      entries.push({ run });
    }
  }
  entries.sort(
    (a, b) => Date.parse(b.run.created_at) - Date.parse(a.run.created_at) || b.run.id - a.run.id,
  );
  return {
    version: 1 as const,
    source,
    scope,
    observedAt: new Date(now).toISOString(),
    entries,
    ranges,
    missing: [],
  };
}
const terminal = (e: DailyAdmission["entries"][number]) =>
  e.run.status === "completed" &&
  e.run.conclusion !== null &&
  e.jobs?.length &&
  e.jobs.every((j) => j.status === "completed" && j.conclusion !== null);
function completeListing(checkpoint: DailyAdmission) {
  const end = Math.floor(Date.parse(checkpoint.observedAt) / 1000);
  return checkpoint.scope.events.every((event) => {
    let next = 0;
    for (const range of checkpoint.ranges.filter((r) => r.event === event)) {
      const to = Date.parse(range.to) / 1000;
      if (!range.complete || Date.parse(range.from) !== next * 1000 || to < next) return false;
      next = to + 1;
    }
    return next === end + 1;
  });
}

/**
 * A manual diagnosis leaves the next daily start available even if diagnosis failed.
 * Require a skipped start and no producer. Older runs used a separate recovery job,
 * so check its outcome when it ran.
 */
function recoveryOnly({ source, entry: row, contradicted }: Evidence) {
  if (
    contradicted ||
    source.runId === row.run.id ||
    row.run.event !== "workflow_dispatch" ||
    !terminal(row) ||
    !row.jobs
  )
    return false;
  const jobs = row.jobs.map((j) => ({ ...j, steps: [] }));
  const starts = jobs.filter((j) => j.name === DAILY_START_JOB);
  const ended = (name: string) => {
    const rows = jobs.filter((j) => j.name === name);
    return rows.length === 1 && ["success", "failure"].includes(rows[0]?.conclusion ?? "");
  };
  const hasRecovery = jobs.some((j) => j.name === RECOVERY_JOB && j.conclusion !== "skipped");
  return (
    starts.length === 1 &&
    starts[0]?.conclusion === "skipped" &&
    ended(hasRecovery ? RECOVERY_JOB : DIAGNOSIS_JOB) &&
    !jobs.some(
      (j) =>
        j.name.startsWith("Quality daily ") &&
        j.name !== RECOVERY_JOB &&
        j.conclusion !== "skipped",
    ) &&
    dailyMode(row.run, jobs) === "other"
  );
}

function contradicts(proof: Evidence, row: z.infer<typeof entry>) {
  const order = (jobs: z.infer<typeof job>[]) => [...jobs].sort((a, b) => a.id - b.id);
  // A failed read is retried. Only a complete jobs census can contradict the saved one.
  return (
    !isDeepStrictEqual(proof.entry.run, row.run) ||
    (row.jobs && !isDeepStrictEqual(order(proof.entry.jobs ?? []), order(row.jobs)))
  );
}

function priorEvidence(checkpoint: DailyAdmission, id: number): Evidence | undefined {
  const proof = checkpoint.missingEvidence?.find((p) => p.entry.run.id === id);
  const row = checkpoint.entries.find((e) => e.run.id === id);
  if (proof) return row && contradicts(proof, row) ? { ...proof, contradicted: true } : proof;
  if (!row) return undefined;
  const evidence = { source: checkpoint.source, entry: row };
  // A row already marked missing may be a later reappearance, not the original observation.
  return completeListing(checkpoint) && !checkpoint.missing.includes(id)
    ? evidence
    : { ...evidence, contradicted: true };
}

/** A fresh complete listing never erases a previously observed missing run. */
export function classifyAdmission(get: Get, fresh: DailyAdmission, prior?: DailyAdmission) {
  if (prior && !isDeepStrictEqual(prior.scope, fresh.scope)) throw new Error("admission-scope");
  const priorEntries = new Map(prior?.entries.map((e) => [e.run.id, e]));
  const listed = completeListing(fresh);
  const absent = [...priorEntries.values()].filter(
    (old) => !fresh.entries.some((e) => e.run.id === old.run.id),
  );
  if (!listed) fresh.entries.push(...absent);
  fresh.missing = [
    ...new Set([...(prior?.missing ?? []), ...(listed ? absent.map((e) => e.run.id) : [])]),
  ];
  const selected: z.infer<typeof runSchema>[] = [];
  const evidence = new Map<number, Evidence>();
  if (prior) {
    for (const id of fresh.missing) {
      const proof = priorEvidence(prior, id);
      if (proof) evidence.set(id, proof);
    }
  }
  let complete = listed;
  for (const e of fresh.entries) {
    const old = priorEntries.get(e.run.id);
    try {
      const jobs =
        !fresh.missing.includes(e.run.id) &&
        old?.jobs &&
        terminal(old) &&
        isDeepStrictEqual(old.run, e.run)
          ? old.jobs.map((j) => ({ ...j, steps: [] }))
          : dailyJobs(get, e.run.id, 1);
      e.jobs = jobs.map(({ id, run_id, run_attempt, name, status, conclusion }) => ({
        id,
        run_id,
        run_attempt,
        name,
        status,
        conclusion,
      }));
      const proof = evidence.get(e.run.id);
      if (proof && contradicts(proof, e)) evidence.set(e.run.id, { ...proof, contradicted: true });
      if (dailyMode(e.run, jobs) === "daily") selected.push(e.run);
    } catch {
      complete = false;
    }
  }
  if (evidence.size) fresh.missingEvidence = [...evidence.values()];
  for (const id of fresh.missing) {
    const proof = evidence.get(id);
    if (!proof || !recoveryOnly(proof)) complete = false;
  }
  return { checkpoint: dailyAdmissionSchema.parse(fresh), complete, selected };
}
const receiptDocument = z.strictObject({
  dailyAdmissionReceipt: z.literal(1),
  receipt: artifactReceiptSchema,
});
export function admissionReceipt(bytes: Buffer, expected: Source) {
  if (bytes.length > 8388608) throw new Error("admission-receipt-size");
  const found = bytes
    .toString("utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        const parsed = receiptDocument.safeParse(JSON.parse(line.slice(line.indexOf("{"))));
        return parsed.success ? [parsed.data.receipt] : [];
      } catch {
        return [];
      }
    });
  if (
    found.length !== 1 ||
    !isDeepStrictEqual(found[0]?.source, expected) ||
    found[0]?.kind !== "quality-checkpoint"
  )
    throw new Error("admission-receipt-binding");
  return found[0];
}
/**
 * Only the fixed successful step authenticates this marker; ordinary receipts are unrelated.
 * The same authenticated payload carries each purpose's last reservation beside the admission.
 */
export async function restoreAdmission(
  get: Get,
  download: (path: string) => Promise<Buffer>,
  fresh: DailyAdmission,
  directory: string,
  now: number,
) {
  let latest:
    | { dailyAdmission: DailyAdmission; explored: ReturnType<typeof restoredExplored> }
    | undefined;
  const pending = new Set<number>();
  for (const { run } of fresh.entries) {
    let authenticatedAdmission = false;
    try {
      const allJobs = dailyJobs(get, run.id, run.run_attempt);
      const paired = allJobs.some((j) => j.name === DAILY_START_JOB);
      const jobs = allJobs.filter((j) => j.name === (paired ? DAILY_START_JOB : DAILY_JOB));
      if (
        jobs.length !== 1 ||
        !jobs[0]?.steps.some(
          (s) =>
            s.name === ADMISSION_RECEIPT_STEP &&
            s.status === "completed" &&
            s.conclusion === "success",
        )
      )
        continue;
      const expected = {
        ...fresh.source,
        runId: run.id,
        attempt: run.run_attempt,
        jobId: jobs[0].id,
        sha: run.head_sha,
      };
      const receipt = admissionReceipt(
        await download(`repos/matchwire/matchwire/actions/jobs/${expected.jobId}/logs`),
        expected,
      );
      const bytes = await download(`repos/matchwire/matchwire/actions/artifacts/${receipt.id}/zip`);
      const acquired = retrieveArtifact(get, (() => bytes) as Download, receipt, directory, now);
      const body = acquired.envelope.payload;
      authenticatedAdmission = !!body && typeof body === "object" && "dailyAdmission" in body;
      const payload = z
        .object({ dailyAdmission: dailyAdmissionSchema })
        .parse(acquired.envelope.payload);
      if (
        !isDeepStrictEqual(payload.dailyAdmission.source, expected) ||
        !isDeepStrictEqual(payload.dailyAdmission.scope, fresh.scope)
      )
        throw new Error("admission-source");
      const checkpoint = payload.dailyAdmission;
      if (!latest) {
        latest = {
          dailyAdmission: checkpoint,
          explored: restoredExplored(acquired.envelope.payload, expected),
        };
        if (!completeListing(fresh)) break;
        for (const id of checkpoint.missing) if (!priorEvidence(checkpoint, id)) pending.add(id);
      } else {
        // Older snapshots supply only the nearest observation of each missing ID.
        for (const id of pending) {
          const proof = priorEvidence(checkpoint, id);
          if (!proof) continue;
          latest.dailyAdmission.missingEvidence ??= [];
          latest.dailyAdmission.missingEvidence.push(proof);
          pending.delete(id);
        }
      }
      if (!pending.size) break;
    } catch (error) {
      // An unread predecessor cannot be passed over to find a more favourable row.
      if (latest) break;
      // Falling back could erase a missing ID from a malformed but authenticated admission.
      if (authenticatedAdmission) throw error;
    }
  }
  return latest;
}
