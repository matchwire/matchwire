import { readRunRange } from "./quality-run-reader";
import { isDeepStrictEqual } from "node:util";
import {
  STRING_SHORT_MAX_LENGTH,
  STRING_MEDIUM_MAX_LENGTH,
  URL_MAX_LENGTH,
} from "@matchwire/schema";
import { artifactReceiptSchema, inventorySchema, inventoryMatches } from "./quality-outcomes";
import { CapacityError } from "./quality-storage";
import { z } from "zod";
import {
  collectRun,
  dailyFreshness,
  jobSchema,
  runSchema,
  WORKFLOWS,
  type Get,
  type Signal,
} from "./quality-snapshot";

export const SCAN_WINDOW_DAYS = 30;
const DAY_MS = 86400_000;
const HOUR_MS = 3600_000;
const SECOND_MS = 1000;

const integer = z.number().int().nonnegative().safe();
const signalSchema = z.object({
  workflow: z.string().max(STRING_SHORT_MAX_LENGTH),
  state: z.enum([
    "success",
    "failure",
    "pending",
    "cancelled",
    "skipped",
    "unmeasured",
    "missing",
    "unavailable",
  ]),
  stale: z.boolean(),
  reason: z.string().max(STRING_MEDIUM_MAX_LENGTH).optional(),
  run: runSchema.optional(),
  key: z.string().max(STRING_MEDIUM_MAX_LENGTH).optional(),
  jobs: z.array(jobSchema).optional(),
  unmeasured: z.array(z.string().max(STRING_MEDIUM_MAX_LENGTH)).optional(),
});
const entrySchema = z.object({
  workflow: z.string().max(STRING_SHORT_MAX_LENGTH),
  runId: integer.positive(),
  attempt: integer.positive(),
  updatedAt: z.string().max(STRING_SHORT_MAX_LENGTH),
  signal: signalSchema.optional(),
  pending: z.array(z.string().max(STRING_SHORT_MAX_LENGTH)),
  publications: z
    .array(z.strictObject({ jobId: integer.positive(), receipt: artifactReceiptSchema }))
    .optional(),
  evidence: z
    .array(
      z.object({
        id: integer.positive(),
        digest: z.string().max(STRING_SHORT_MAX_LENGTH),
        expiresAt: z.iso.datetime().max(STRING_SHORT_MAX_LENGTH),
      }),
    )
    .optional(),
  receipt: z
    .object({
      key: z.string().max(STRING_MEDIUM_MAX_LENGTH),
      processed: z.string().min(1).max(URL_MAX_LENGTH),
      durableEvidence: z.string().min(1).max(URL_MAX_LENGTH),
      manifest: z
        .object({ artifact: artifactReceiptSchema, inventory: inventorySchema })
        .optional(),
    })
    .optional(),
});
export const checkpointSchema = z
  .object({
    version: z.literal(1),
    isolation: z
      .object({
        workflow: z.literal("harness-tests.yml"),
        runId: integer.positive(),
        sha: z.string().regex(/^[a-f0-9]{40}$/),
      })
      .optional(),
    repo: z.string().max(STRING_SHORT_MAX_LENGTH),
    branch: z.string().max(STRING_MEDIUM_MAX_LENGTH),
    observedAt: z.iso.datetime().max(STRING_SHORT_MAX_LENGTH),
    entries: z.record(z.string().max(STRING_MEDIUM_MAX_LENGTH), entrySchema),
  })
  .superRefine((checkpoint, context) => {
    for (const [key, entry] of Object.entries(checkpoint.entries)) {
      if (entry.publications === undefined) continue;
      const run = entry.signal?.run,
        jobs = entry.signal?.jobs;
      if (
        !run ||
        !jobs ||
        key !== keyFor(checkpoint.repo, entry.workflow, entry.runId, entry.attempt) ||
        entry.signal?.key !== key ||
        entry.signal.workflow !== entry.workflow ||
        run.id !== entry.runId ||
        run.run_attempt !== entry.attempt ||
        run.head_branch !== checkpoint.branch ||
        run.path !== `.github/workflows/${entry.workflow}` ||
        new Set(entry.publications.map((p) => p.jobId)).size !== entry.publications.length ||
        entry.publications.some(({ jobId, receipt }) => {
          const source = receipt.source;
          return (
            !jobs.some(
              (j) => j.id === jobId && j.run_id === entry.runId && j.run_attempt === entry.attempt,
            ) ||
            source.repo !== checkpoint.repo ||
            source.branch !== checkpoint.branch ||
            source.workflow !== entry.workflow ||
            source.runId !== entry.runId ||
            source.sha !== run.head_sha ||
            source.attempt > entry.attempt ||
            (source.attempt === entry.attempt && source.jobId !== jobId)
          );
        })
      )
        context.addIssue({
          code: "custom",
          message: "publication-binding",
          path: ["entries", key, "publications"],
        });
    }
  });
export type Checkpoint = z.infer<typeof checkpointSchema>;
export type Entry = z.infer<typeof entrySchema>;
export type Receipt = NonNullable<Entry["receipt"]>;
export interface Summary {
  version: 1;
  repo: string;
  branch: string;
  observedAt: string;
  reconcileKeys: boolean;
  ranges: { workflow: string; from: string; to: string; complete: boolean }[];
  missing: { workflow: string; runId?: number; reason: string }[];
  signals: Signal[];
  changed: string[];
  redelivered: string[];
  eligible: string[];
}
export const keyFor = (repo: string, workflow: string, runId: number, attempt: number) =>
  `quality:${repo}:${workflow}:${runId}:${attempt}`;

const publicationOnly = (entry: Entry) =>
  ["not-daily", "recovery-only"].includes(entry.signal?.reason ?? "") ||
  (!entry.evidence?.length &&
    entry.publications?.some(
      (p) => p.receipt.kind === "quality-evidence" && p.receipt.source.attempt < entry.attempt,
    ));

function addMissingSignals(workflows: readonly string[], summary: Summary) {
  for (const workflow of workflows)
    if (workflow !== "harness-tests.yml" && !summary.signals.some((s) => s.workflow === workflow))
      summary.signals.push({ workflow, state: "missing", stale: true });
}

/**
 * The scan window's listing is re-enumerated on every call, not a created-at high-water
 * mark: a rerun moves its run's row there. Outside harness-tests.yml a settled entry the
 * listing row leaves unchanged is carried unread, and one that left the window is not
 * read by ID; an entry with anything unknown is reread wherever it is.
 */
export function incremental(
  get: Get,
  options: {
    repo: string;
    branch: string;
    now?: number;
    checkpoint?: unknown;
    receipts?: Receipt[];
    runId?: number;
    maxAgeHours?: number;
    maxRequests?: number;
    deadline?: number;
    reuseSnapshot?: (entry: Entry) => boolean;
    retire?: (entry: Entry, entries: Checkpoint["entries"]) => boolean;
    evidence?: (entry: Entry) => NonNullable<Entry["evidence"]> | null;
  },
) {
  const { repo, branch, runId } = options;
  const workflows: readonly string[] = WORKFLOWS;
  z.string()
    .max(STRING_SHORT_MAX_LENGTH)
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .parse(repo);
  z.string().min(1).max(STRING_MEDIUM_MAX_LENGTH).parse(branch);
  if (runId !== undefined) integer.positive().parse(runId);
  const now = z
    .number()
    .finite()
    .parse(options.now ?? Date.now());
  const maxAgeHours = z
    .number()
    .positive()
    .finite()
    .parse(options.maxAgeHours ?? 36);
  const limit = integer.positive().parse(options.maxRequests ?? 2000);
  const observedAt = new Date(now).toISOString();
  const from = Math.floor((now - SCAN_WINDOW_DAYS * DAY_MS) / SECOND_MS);
  const to = Math.floor(now / SECOND_MS);
  const parsed = checkpointSchema.safeParse(options.checkpoint);
  const valid =
    parsed.success &&
    parsed.data.repo === repo &&
    parsed.data.branch === branch &&
    parsed.data.isolation === undefined &&
    Object.entries(parsed.data.entries).every(
      ([key, entry]) =>
        key === keyFor(repo, entry.workflow, entry.runId, entry.attempt) &&
        workflows.includes(entry.workflow) &&
        (!entry.signal?.run ||
          (entry.signal.run.id === entry.runId &&
            entry.signal.run.run_attempt === entry.attempt &&
            entry.signal.key === key &&
            entry.signal.run.head_branch === branch &&
            entry.signal.run.path === `.github/workflows/${entry.workflow}`)),
    );
  const checkpoint: Checkpoint = valid
    ? parsed.data
    : { version: 1, repo, branch, observedAt, entries: {} };
  checkpoint.observedAt = observedAt;
  const summary: Summary = {
    version: 1,
    repo,
    branch,
    observedAt,
    reconcileKeys: !valid,
    ranges: [],
    missing: [],
    signals: [],
    changed: [],
    redelivered: [],
    eligible: [],
  };
  const base = `repos/${repo}`;
  let requestCount = 0;
  const read: Get = (endpoint) => {
    if (++requestCount > limit || Date.now() > (options.deadline ?? Infinity))
      throw new Error("budget");
    return get(endpoint);
  };
  const runs = new Map<number, z.infer<typeof runSchema>>();
  const add = (raw: unknown, workflow: string, explicit = false) => {
    const run = runSchema.parse(raw);
    if (
      run.head_branch !== branch ||
      run.path !== `.github/workflows/${workflow}` ||
      !(
        run.event === "schedule" ||
        ((explicit || workflow === "harness-tests.yml") && run.event === "workflow_dispatch")
      )
    )
      throw new Error("source");
    const previous = runs.get(run.id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(run)) throw new Error("changed");
    runs.set(run.id, run);
    return run;
  };

  const addExplicit = (raw: unknown, workflow: string) => add(raw, workflow, true);
  const scan = (workflow: string, start: number, end: number, event: string) => {
    const result = readRunRange(read, { repo, branch, workflow, event }, start, end);
    summary.ranges.push(...result.ranges);
    if (!result.complete) summary.missing.push({ workflow, reason: "scan-incomplete" });
    for (const run of result.runs) {
      try {
        add(run, workflow);
      } catch {
        summary.missing.push({ workflow, reason: "scan-incomplete" });
      }
    }
  };
  if (runId === undefined) {
    for (const workflow of workflows)
      for (const event of workflow === "harness-tests.yml"
        ? ["workflow_dispatch", "schedule"]
        : ["schedule"])
        scan(workflow, from, to, event);
  } else {
    let run: z.infer<typeof runSchema> | undefined;
    try {
      run = runSchema.parse(read(`${base}/actions/runs/${runId}`));
    } catch {
      summary.missing.push({
        workflow: workflows[0] ?? "eval.yml",
        runId,
        reason: "run-unavailable",
      });
    }
    if (run) {
      const workflow = workflows.find((w) => run.path === `.github/workflows/${w}`);
      if (!workflow || run.id !== runId) throw new Error("unsupported-source");
      addExplicit(run, workflow);
    }
  }
  // Outside harness-tests.yml an entry has no publication batch to carry it. It is settled
  // while its saved snapshot is complete and nothing about it is unknown (evidence and a
  // writer it waits for are not). A success waits only for the writer of evidence it
  // holds; any other marker on it is what a partial round added, and a read clears it.
  const whole = (entry: Entry | undefined): entry is Entry =>
    entry?.signal?.run?.status === "completed" &&
    !!entry.signal.jobs?.length &&
    entry.signal.jobs.every((job) => job.status === "completed");
  const settled = (entry: Entry) =>
    entry.workflow !== "harness-tests.yml" &&
    whole(entry) &&
    entry.pending.every((p) => p === "writer" || p === "artifact") &&
    (entry.signal?.state !== "success" || !entry.pending.length || !!entry.evidence?.length) &&
    (options.reuseSnapshot?.(entry) ?? true);
  // A run row leaves a settled entry unchanged when it names the same commit and event
  // and, for the latest attempt, the update time saved from it; an older attempt is frozen.
  const unchanged = (entry: Entry, row: z.infer<typeof runSchema>) =>
    settled(entry) &&
    entry.signal?.run?.head_sha === row.head_sha &&
    entry.signal.run.event === row.event &&
    (entry.attempt < row.run_attempt ||
      (entry.attempt === row.run_attempt && entry.updatedAt === row.updated_at));
  const saved = new Map<number, Entry[]>();
  for (const entry of Object.values(checkpoint.entries))
    saved.set(entry.runId, [...(saved.get(entry.runId) ?? []), entry]);
  const direct = new Set<number>();
  const pendingRuns = new Map(
    Object.values(checkpoint.entries)
      .filter((e) => e.pending.length)
      .map((e) => [e.runId, e.workflow]),
  );
  for (const [id, workflow] of pendingRuns)
    if (!runs.has(id)) {
      // A settled run that left the scan window is kept as saved, unread.
      if (
        (saved.get(id) ?? []).every(
          (e) => settled(e) && Date.parse(e.signal?.run?.created_at ?? "") < from * SECOND_MS,
        )
      ) {
        summary.missing.push({ workflow, runId: id, reason: "outside-window" });
        continue;
      }
      try {
        const run = addExplicit(read(`${base}/actions/runs/${id}`), workflow);
        if (run.id !== id) {
          runs.delete(run.id);
          throw new Error("run-id");
        }
        if (workflow !== "harness-tests.yml") direct.add(id);
        if (Date.parse(run.created_at) < from * SECOND_MS)
          summary.missing.push({ workflow, runId: id, reason: "outside-window" });
      } catch {
        summary.missing.push({ workflow, runId: id, reason: "run-unavailable" });
      }
    }
  const changed = new Set<string>();
  for (const listed of runs.values()) {
    const workflow = listed.path.slice(".github/workflows/".length);
    // A run whose every attempt is saved unchanged against its row is asked nothing more;
    // the count is of saved entries, never of the attempts the row claims.
    const held = saved.get(listed.id) ?? [];
    if (
      listed.id !== runId &&
      held.length === listed.run_attempt &&
      held.every((entry) => unchanged(entry, listed))
    )
      continue;
    let latest = listed;
    try {
      // A row this call already read by ID is not read again.
      const candidate = direct.has(listed.id)
        ? listed
        : runSchema.parse(read(`${base}/actions/runs/${listed.id}`));
      if (
        candidate.id !== listed.id ||
        candidate.head_sha !== listed.head_sha ||
        candidate.path !== listed.path ||
        candidate.head_branch !== branch ||
        candidate.event !== listed.event ||
        candidate.run_attempt < listed.run_attempt
      )
        throw new Error("source");
      latest = candidate;
    } catch {
      summary.missing.push({ workflow, runId: listed.id, reason: "metadata-unavailable" });
      const key = keyFor(repo, workflow, listed.id, listed.run_attempt);
      const entry = checkpoint.entries[key] ?? {
        workflow,
        runId: listed.id,
        attempt: listed.run_attempt,
        updatedAt: listed.updated_at,
        pending: [],
      };
      if (!entry.pending.includes("metadata")) entry.pending.push("metadata");
      checkpoint.entries[key] = entry;
      continue;
    }
    for (let attempt = 1; attempt <= latest.run_attempt; attempt++) {
      const key = keyFor(repo, workflow, latest.id, attempt);
      const prior = checkpoint.entries[key];
      // Carrying an unchanged entry needs no request, so no budget either.
      if (prior && unchanged(prior, latest)) continue;
      if (requestCount >= limit || Date.now() > (options.deadline ?? Infinity)) {
        checkpoint.entries[key] = prior ?? {
          workflow,
          runId: latest.id,
          attempt,
          updatedAt: latest.updated_at,
          pending: ["snapshot"],
        };
        if (prior && !prior.pending.includes("snapshot")) prior.pending.push("snapshot");
        summary.missing.push({ workflow, runId: latest.id, reason: "attempts-incomplete" });
        break;
      }
      // A whole harness-tests.yml entry whose jobs still match waits only for its writer and
      // is not re-snapshotted. One pending anything else refreshes, and so does every entry
      // outside harness-tests.yml that reached here.
      if (
        workflow === "harness-tests.yml" &&
        whole(prior) &&
        (options.reuseSnapshot?.(prior) ?? true) &&
        !prior.pending.some((p) => p !== "writer") &&
        (attempt < latest.run_attempt || prior.updatedAt === latest.updated_at)
      )
        continue;
      const entry: Entry = {
        workflow,
        runId: latest.id,
        attempt,
        updatedAt: latest.updated_at,
        pending: [],
        evidence: prior?.evidence,
        receipt: prior?.receipt?.manifest ? prior.receipt : undefined,
      };
      try {
        const endpoint = `${base}/actions/runs/${latest.id}/attempts/${attempt}`;
        const snapshot = runSchema.parse(read(endpoint));
        if (
          snapshot.id !== latest.id ||
          snapshot.run_attempt !== attempt ||
          snapshot.head_sha !== latest.head_sha
        )
          throw new Error("snapshot");
        const signal = collectRun(
          read,
          base,
          branch,
          workflow,
          snapshot,
          now,
          maxAgeHours,
          latest.event === "workflow_dispatch",
          true,
        );
        if (["not-daily", "recovery-only"].includes(signal.reason ?? "")) {
          if (prior?.publications !== undefined) {
            // A saved row without a job (a run cancelled while waiting for a runner) was
            // saved before its finished run was read as a nonproducer: the row keeps its
            // publication mapping and records that, with nothing left to wait for.
            if (!prior.signal?.jobs?.length) {
              prior.signal = signal;
              prior.pending = prior.pending.filter((p) => p !== "writer" && p !== "artifact");
            }
            continue;
          }
          delete checkpoint.entries[key];
          continue;
        }
        entry.signal = signal;
        // The latest attempt keeps the run row read before its attempt row: the two are
        // different views, and the next invocation compares this value with a run row.
        if (attempt < latest.run_attempt) entry.updatedAt = snapshot.updated_at;
        if (signal.state !== "success" || workflow === "harness-tests.yml")
          entry.pending.push(signal.state === "pending" ? "run" : "writer");
        if (!isDeepStrictEqual(prior?.signal, signal)) changed.add(key);
        else {
          entry.publications = prior?.publications;
          entry.receipt = prior?.receipt;
          entry.evidence = prior?.evidence;
        }
      } catch {
        entry.pending = [...new Set([...(prior?.pending ?? []), "snapshot"])];
        entry.receipt = prior?.receipt;
        entry.signal = prior?.signal;
        entry.publications = prior?.publications;
      }
      checkpoint.entries[key] = entry;
    }
  }
  if (options.evidence)
    for (const [key, entry] of Object.entries(checkpoint.entries)) {
      if (publicationOnly(entry)) continue;
      if ((!entry.pending.length && !entry.receipt) || !entry.signal?.run) continue;
      try {
        if (entry.pending.some((p) => p === "snapshot" || p === "metadata"))
          throw new Error("snapshot-unavailable");
        const previousEvidence = JSON.stringify(entry.evidence);
        const evidence = options.evidence(entry);
        if (evidence === null) {
          if (entry.publications === undefined) delete checkpoint.entries[key];
          else entry.pending = [];
          changed.delete(key);
          continue;
        }
        if (!evidence.length) throw new Error("evidence-missing");
        if (JSON.stringify(evidence) !== previousEvidence) {
          changed.add(key);
          entry.receipt = undefined;
          if (!entry.pending.includes("writer")) entry.pending.push("writer");
        }
        entry.evidence = evidence;
        entry.pending = entry.pending.filter((p) => p !== "artifact");
      } catch (error) {
        if (error instanceof CapacityError)
          summary.missing.push({
            workflow: entry.workflow,
            runId: entry.runId,
            reason: error.message,
          });
        if (!entry.pending.includes("artifact")) entry.pending.push("artifact");
      }
    }
  for (const receipt of options.receipts ?? []) {
    const check = entrySchema.shape.receipt.safeParse(receipt);
    if (!check.success || !check.data) continue;
    const entry = checkpoint.entries[receipt.key];
    if (
      entry?.signal &&
      !entry.pending.some((p) => p !== "writer") &&
      (!check.data.manifest || inventoryMatches(check.data.manifest.inventory, entry, repo))
    )
      entry.receipt = check.data;
  }
  for (const [key, entry] of Object.entries(checkpoint.entries)) {
    if (
      entry.receipt?.manifest &&
      !inventoryMatches(entry.receipt.manifest.inventory, entry, repo)
    ) {
      entry.receipt = undefined;
      if (!entry.pending.includes("writer")) entry.pending.push("writer");
    }
    if (entry.receipt?.key === key && !entry.pending.some((p) => p !== "writer"))
      entry.pending = entry.pending.filter((p) => p !== "writer");
    let released = true;
    if (
      !entry.pending.length &&
      entry.receipt?.key === key &&
      entry.evidence?.length &&
      options.retire
    ) {
      try {
        released = options.retire(entry, checkpoint.entries) !== false;
      } catch {
        released = false;
        summary.missing.push({
          workflow: entry.workflow,
          runId: entry.runId,
          reason: "retirement-incomplete",
        });
      }
    }
    if (
      released &&
      (!entry.evidence?.length || entry.receipt?.key === key) &&
      !entry.pending.length &&
      entry.publications === undefined &&
      entry.signal?.run &&
      Date.parse(entry.signal.run.created_at) < from * SECOND_MS
    ) {
      delete checkpoint.entries[key];
      continue;
    }
    if (publicationOnly(entry)) continue;
    if (entry.signal)
      summary.signals.push({
        ...entry.signal,
        stale: now - Date.parse(entry.signal.run?.created_at ?? observedAt) > maxAgeHours * HOUR_MS,
      });
    if (changed.has(key)) summary.changed.push(key);
    if (entry.pending.includes("writer")) {
      summary.eligible.push(key);
      if (!changed.has(key)) summary.redelivered.push(key);
    }
  }
  addMissingSignals(workflows, summary);
  if (runId === undefined && branch === "main")
    summary.signals.push(
      dailyFreshness(
        read,
        base,
        summary.signals,
        summary.missing.some(
          (m) => m.workflow === "harness-tests.yml" && m.reason !== "outside-window",
        ) ||
          Object.values(checkpoint.entries).some(
            (e) =>
              e.workflow === "harness-tests.yml" &&
              e.pending.some((p) => ["metadata", "snapshot"].includes(p)),
          ),
      ),
    );
  return { summary, checkpoint };
}
