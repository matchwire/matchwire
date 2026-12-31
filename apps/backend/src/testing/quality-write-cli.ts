import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  artifactName,
  envelopeSchema,
  ghDownload,
  retrieveArtifact,
  sourceSchema,
  type Download,
  type Source,
} from "@matchwire/evals/quality-artifacts";
import {
  boundedBytes,
  loadJson,
  reserveStore,
  saveJson,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import {
  artifactReceiptSchema,
  inventorySchema,
  validateInventory,
  type Outcome,
} from "@matchwire/evals/quality-outcomes";
import { dailyJobs, WRITER_JOB } from "@matchwire/evals/quality-collection";
import { diagnoseAndWrite } from "./quality-write";
import { findPrOwners, recordPrEvidence } from "./quality-pr-evidence";
import {
  causeSchema,
  causesSchema,
  writeInventory,
  type InventoryResult,
} from "./quality-write-inventory";
import { settledOutcomes } from "./quality-write-consumer";
import { pendingCounts } from "./quality-write-pending";
import {
  connectGitHub,
  githubConfigSchema,
  GitHubQualityWriter,
  GitHubWriterAdapter,
} from "@matchwire/evals/quality-github-writer";
import {
  callerSchema,
  localScope,
  collectScope,
  mergeScope,
  restoreScope,
  observeScope,
  validateScope,
  type ScopeCheckpoint,
} from "./quality-write-scope";
import { readScopeHistory } from "./quality-write-history";
import { retireReferences, scopeRetention } from "./quality-write-retention";
import { inventoryDigest } from "./quality-diagnosis-checkpoint";
import {
  checkpointFilesSchema,
  publicationJobs,
  collectCheckpointFiles,
  restoreCheckpointFiles,
  validateCheckpointFiles,
} from "./quality-write-checkpoint";
import { ghFailure } from "./quality-stop-line";
import { countReads, readOperation, writerStop, type WriterStage } from "./quality-write-stop";

const GH_API_TIMEOUT_MS = 30_000;
const GH_API_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
// A record leaves with its original after seven days and the daily writer runs once a day.
const RESTORE_PREDECESSORS = 8;
// The prepare step read the same API seconds earlier, so an unanswered publication-source read
// is a short outage: three attempts in all, and a rate limit is not waited out inside the job.
const SOURCE_READ_WAITS_MS = [1_000, 3_000];

const { values } = parseArgs({
  options: {
    "github-config": { type: "string" },
    "scope-caller": { type: "string" },
    record: { type: "string" },
    receipt: { type: "string" },
    store: { type: "string" },
    cause: { type: "string" },
    repo: { type: "string" },
    inventory: { type: "string" },
    causes: { type: "string" },
    diagnoses: { type: "string" },
    restore: { type: "string" },
  },
});
// Every `gh` call of this CLI goes through these three, so a failed one is counted once and
// what it throws carries no text of the call.
const reads = countReads();
const answer = (method: "GET" | "POST", endpoint: string, call: () => Buffer): unknown => {
  let body: Buffer;
  try {
    body = call();
  } catch (error) {
    throw reads.failed(readOperation(endpoint, method), ghFailure(error));
  }
  try {
    return JSON.parse(body.toString());
  } catch {
    throw reads.failed(readOperation(endpoint, method), { kind: "parse", status: "unknown" });
  }
};
const get = (endpoint: string) =>
  answer("GET", endpoint, () =>
    execFileSync("gh", ["api", "--method", "GET", endpoint], {
      timeout: GH_API_TIMEOUT_MS,
      maxBuffer: GH_API_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
const post = (endpoint: string, body: { body: string }) =>
  answer("POST", endpoint, () =>
    execFileSync("gh", ["api", "--method", "POST", endpoint, "--input", "-"], {
      input: JSON.stringify(body),
      timeout: GH_API_TIMEOUT_MS,
      maxBuffer: GH_API_MAX_BUFFER_BYTES,
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );
const download: Download = (endpoint, timeout) => {
  try {
    return ghDownload(endpoint, timeout);
  } catch (error) {
    throw reads.failed(readOperation(endpoint, "GET"), ghFailure(error));
  }
};
const abort = new AbortController(),
  stop = () => abort.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
let publish: ((result?: InventoryResult) => void) | undefined;
let unmaterialized: [string, string][] = [];
let scope: ScopeCheckpoint | undefined;
// What the restored writer publication settled; every publication of this run keeps it.
let settled: Outcome[] = [];
let settledReceipt: z.infer<typeof artifactReceiptSchema> | undefined;
// The publication this run was asked to restore from and has not read. A publication that
// carries it as `predecessor` tells the next run's restore where to continue.
let unread: z.infer<typeof artifactReceiptSchema> | undefined;
// No attempt at the publication source was answered, so this run published nothing at all.
let isSourceUnread = false;
let stage: WriterStage = "invocation";
try {
  if (!values.store || !values.repo) throw new Error("invalid-invocation");
  const repo = sourceSchema.shape.repo.parse(values.repo),
    directory = resolve(values.store);
  mkdirSync(directory, { recursive: true });
  const inventory = values.inventory
    ? validateInventory(inventorySchema.parse(loadJson(resolve(values.inventory))))
    : undefined;
  const isInventoryOutOfScope = inventory && inventory.source.repo !== repo;
  if (isInventoryOutOfScope) throw new Error("inventory-scope");
  const isInvalidWriteInput = inventory
    ? Number(!!values.causes) + Number(!!values.diagnoses) !== 1 ||
      // A person at a terminal names the causes; a job hands on the diagnosis it ran.
      (values.causes && process.env.GITHUB_ACTIONS === "true") ||
      values.record ||
      values.receipt ||
      values.cause
    : !values.cause ||
      Number(!!values.record) + Number(!!values.receipt) !== 1 ||
      values.causes ||
      values.diagnoses ||
      values.restore;
  if (isInvalidWriteInput) throw new Error("write-input");
  if (values.restore)
    try {
      unread = artifactReceiptSchema.parse(loadJson(resolve(values.restore)));
    } catch {
      /* A receipt that cannot be read names nothing; the restore below refuses it. */
    }
  // Nothing is written without the operator's destination: a missing one ends the run red.
  if (!values["github-config"]) throw new Error("writer-config-required");
  const selected = githubConfigSchema.parse(loadJson(resolve(values["github-config"])));
  if (selected.repository !== repo) throw new Error("config-repository-mismatch");
  if (inventory) scope = localScope(directory, selected);
  let publicationSource: Source | undefined;
  if (inventory && process.env.GITHUB_ACTIONS === "true") {
    stage = "source";
    const runId = Number(process.env.GITHUB_RUN_ID),
      attempt = Number(process.env.GITHUB_RUN_ATTEMPT),
      base = `repos/${repo}/actions/runs/${runId}/attempts/${attempt}`;
    // Unanswered is the call itself failing; an answer the checks below refuse is not reread.
    let isAnswered = true;
    const ask = (endpoint: string) => {
      try {
        return get(endpoint);
      } catch (error) {
        isAnswered = false;
        throw error;
      }
    };
    // Every attempt starts at the run, so the run and its jobs are one attempt's answers.
    const readSource = () => ({
      run: z
        .object({
          id: z.literal(runId),
          run_attempt: z.literal(attempt),
          path: z.literal(".github/workflows/harness-tests.yml"),
          head_sha: sourceSchema.shape.sha,
          head_branch: z.string(),
        })
        .parse(ask(base)),
      jobs: publicationJobs(ask, base),
    });
    let read: ReturnType<typeof readSource> | undefined;
    for (const wait of [...SOURCE_READ_WAITS_MS, undefined]) {
      isAnswered = true;
      try {
        read = readSource();
        break;
      } catch (error) {
        if (isAnswered) throw error;
        // A stop during the wait ends it, and no further read is sent.
        const isResumed =
          wait !== undefined &&
          (await pause(wait, undefined, { signal: abort.signal }).then(
            () => true,
            () => false,
          ));
        if (!isResumed) {
          isSourceUnread = true;
          throw error;
        }
      }
    }
    if (!read) throw new Error("publication-source");
    const { run } = read;
    const matching = read.jobs.filter((j) => j.name === WRITER_JOB);
    if (matching.length !== 1 || process.env.GITHUB_REPOSITORY !== repo)
      throw new Error("publication-source");
    const source = sourceSchema.parse({
      repo,
      runId,
      attempt,
      jobId: matching[0]?.id,
      workflow: "harness-tests.yml",
      sha: run.head_sha,
      branch: run.head_branch,
    });
    publicationSource = source;
    publish = (
      result: InventoryResult = {
        state: "pending",
        inventory,
        outcomes: settled,
        pending: inventory.trials.map((t) => ({
          occurrence: t.occurrence,
          reason: unread ? "restore-unread" : "operation-in-progress",
        })),
      },
    ) => {
      const files = collectCheckpointFiles(directory, inventory, selected);
      const retained = unmaterialized.filter(
        ([name, content], i, entries) =>
          files[name] !== content &&
          entries.findIndex(([n, c]) => n === name && c === content) === i,
      );
      const envelope = envelopeSchema.parse({
        version: 1,
        kind: "quality-checkpoint",
        source,
        payload: {
          qualityWrite: {
            inventory,
            result,
            files,
            ...(scope ? { scope: collectScope(scope, directory, inventory, selected) } : {}),
            ...(retained.length ? { unmaterialized: retained } : {}),
            ...(unread ? { predecessor: unread } : {}),
          },
          ...(result.state === "complete" ? { outcomeManifest: result.manifest } : {}),
        },
      });
      const file = join(directory, artifactName(envelope.kind, source));
      reserveStore(directory, file, boundedBytes(envelope).length, STORE_BYTES);
      saveJson(file, envelope);
      appendFileSync(
        z.string().parse(process.env.GITHUB_OUTPUT),
        `file=${file}\nsource=${JSON.stringify(source)}\ncomplete=${result.state === "complete"}\n`,
      );
    };
  }
  if (scope && publicationSource && values["scope-caller"]) {
    stage = "scope";
    await new GitHubWriterAdapter(connectGitHub(process.env.GH_TOKEN), selected).scope();
    const history = readScopeHistory(
      get,
      download,
      directory,
      selected,
      callerSchema.parse(loadJson(resolve(values["scope-caller"]))),
      publicationSource,
    );
    mergeScope(scope, history);
    scope.history = history.history;
    restoreScope(scope, directory, selected);
  }
  // Verified writer checkpoints contain only operation/diagnosis summaries, never nonbug originals.
  if (values.restore) {
    stage = "restore";
    if (!inventory) throw new Error("restore-inventory");
    const requested = unread;
    if (!requested) throw new Error("restore-receipt");
    const followed = new Set<number>();
    for (let receipt: typeof requested | undefined = requested; receipt; receipt = unread) {
      if (followed.has(receipt.id) || followed.size > RESTORE_PREDECESSORS) {
        unread = requested;
        throw new Error("restore-predecessors");
      }
      followed.add(receipt.id);
      unread = receipt;
      // A receipt read out of a publication never picks where the next read goes.
      const isForeign =
        receipt.source.repo !== repo ||
        receipt.source.branch !== inventory.source.branch ||
        receipt.source.workflow !== "harness-tests.yml";
      if (
        values.diagnoses
          ? isForeign ||
            !dailyJobs(get, receipt.source.runId, receipt.source.attempt).some(
              (j) => j.id === receipt.source.jobId && j.name === WRITER_JOB,
            )
          : receipt !== requested && isForeign
      )
        throw new Error("restore-writer-source");
      const restored = retrieveArtifact(get, download, receipt, directory);
      const saved = z
        .object({
          qualityWrite: z.object({
            inventory: inventorySchema,
            files: checkpointFilesSchema,
            unmaterialized: z
              .array(z.tuple([checkpointFilesSchema.keyType, checkpointFilesSchema.valueType]))
              .optional(),
            scope: z.unknown().optional(),
            predecessor: artifactReceiptSchema.optional(),
          }),
        })
        .parse(restored.envelope.payload).qualityWrite;
      if (
        JSON.stringify(saved.inventory) !== JSON.stringify(inventory) ||
        restored.envelope.source.repo !== repo
      )
        throw new Error("restore-inventory");
      // What the publication carried is held from the moment it is read, so a check or a write
      // that stops below still publishes its progress and its settled outcomes.
      unmaterialized.push(...Object.entries(saved.files), ...(saved.unmaterialized ?? []));
      // A publication that names one it could not read hands the restore on to that one.
      unread = saved.predecessor;
      if (values.diagnoses && !unread) {
        settled = settledOutcomes(inventory, restored.envelope.payload);
        settledReceipt = receipt;
      }
      if (scope && saved.scope) {
        mergeScope(scope, validateScope(saved.scope, selected));
        restoreScope(scope, directory, selected);
      }
    }
    const files: Record<string, string> = {};
    for (const [name, content] of unmaterialized) {
      validateCheckpointFiles({ [name]: content }, inventory, selected);
      if (files[name] !== undefined && files[name] !== content)
        throw new Error("restore-conflicting-progress");
      files[name] = content;
    }
    restoreCheckpointFiles(files, inventory, selected, directory);
    unmaterialized = [];
  }
  if (scope && inventory) {
    stage = "scope";
    collectScope(scope, directory, inventory, selected);
    const entry = scope.inventories.find(
      (e) => inventoryDigest(e.inventory) === inventoryDigest(inventory),
    );
    if (entry && publicationSource) entry.selected = publicationSource;
    const adapter = new GitHubWriterAdapter(connectGitHub(process.env.GH_TOKEN), selected);
    await observeScope(scope, adapter);
    await retireReferences(scope, inventory, directory, get, download, adapter);
  }
  stage = "checkpoint";
  publish?.();
  stage = "connect";
  const writer = new GitHubQualityWriter(connectGitHub(process.env.GH_TOKEN), selected, directory, {
    checkpoint: () => publish?.(),
    ...(scope && inventory && publicationSource && values["scope-caller"]
      ? {
          retention: scopeRetention(
            scope,
            inventory,
            () => {
              if (!scope || !publicationSource || !values["scope-caller"])
                throw new Error("retention-source");
              collectScope(scope, directory, inventory, selected);
              return readScopeHistory(
                get,
                download,
                directory,
                selected,
                callerSchema.parse(loadJson(resolve(values["scope-caller"]))),
                publicationSource,
              );
            },
            () => publish?.(),
          ),
        }
      : {}),
  });
  const options = {
    repository: fileURLToPath(new URL("../../../../", import.meta.url)),
    directory,
    databaseUrl: process.env.DATABASE_URL ?? "",
    signal: abort.signal,
    repo,
    writer,
    existingPrs: async (occurrence: string, identity?: string) =>
      findPrOwners(repo, occurrence, identity, get),
    recordPrEvidence: (owner: string, finding: Parameters<typeof recordPrEvidence>[2]) =>
      recordPrEvidence(repo, owner, finding, directory, get, post, () => publish?.()),
  };
  if (inventory) {
    stage = "diagnoses";
    const result = await writeInventory(inventory, {
      ...options,
      get,
      download,
      stage: (name) => {
        stage = name;
      },
      ...(values.diagnoses
        ? {
            diagnoses: z.array(artifactReceiptSchema).parse(loadJson(resolve(values.diagnoses))),
            ...(settledReceipt ? { settled: settledReceipt } : {}),
            ...(publicationSource ? { publicationSource } : {}),
          }
        : { causes: causesSchema.parse(loadJson(resolve(values.causes ?? ""))) }),
    });
    stage = "result";
    // A failure after this point still publishes what this run settled.
    settled = result.state === "complete" ? result.manifest.outcomes : result.outcomes;
    if (scope) {
      collectScope(scope, directory, inventory, selected);
      await observeScope(
        scope,
        new GitHubWriterAdapter(connectGitHub(process.env.GH_TOKEN), selected),
      );
    }
    publish?.(result);
    // The job log is public: a publishing run prints its state and, when pending, how many
    // trials stopped for which listed reason; the result itself goes to the publication.
    const line = () => ({
      state: result.state,
      retentionDays: 30,
      ...(result.state === "pending" ? { pending: pendingCounts(result.pending) } : {}),
    });
    console.log(JSON.stringify(publish ? line() : result));
    process.exitCode = result.state === "pending" ? 1 : 0;
  } else {
    stage = "record";
    const cause = causeSchema.parse(loadJson(resolve(values.cause ?? "")));
    const input = values.record
      ? resolve(values.record)
      : {
          receipt: artifactReceiptSchema.parse(loadJson(resolve(values.receipt ?? ""))),
          get,
          download,
        };
    const result = await diagnoseAndWrite(input, {
      ...options,
      lookupCause: cause.cause.identity,
      attribute: async () => ({ ...cause.cause, expected: cause.expected, actual: cause.actual }),
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.state === "pending" ? 1 : 0;
  }
} catch (error) {
  try {
    publish?.();
  } catch {
    /* Keep the previous checkpoint and restored download on capacity/validation failure. */
  }
  console.log(
    JSON.stringify({
      state: "pending",
      reason: isSourceUnread
        ? "publication-source-unread"
        : unread
          ? "restore-unread"
          : "writer-input-or-connection-unavailable",
      // The job log is public: the stage, the kind of failure and the reads that failed are
      // fixed words, digits and key names, never the exception's own text.
      stage,
      ...writerStop(error),
      ...reads.report(),
    }),
  );
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
