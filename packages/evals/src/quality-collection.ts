export {
  admissionListing,
  classifyAdmission,
  restoreAdmission,
  dailyAdmissionSchema,
} from "./quality-daily-admission";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  envelopeSchema,
  EvidenceMismatch,
  hash,
  listArtifacts,
  retrieveArtifact,
  type ArtifactReceipt,
  type Download,
  type Envelope,
  type Source,
} from "./quality-artifacts";
import { manifestReceipt } from "./quality-outcomes";
import {
  checkpointSchema,
  incremental,
  SCAN_WINDOW_DAYS,
  keyFor,
  type Entry,
  type Receipt,
} from "./quality-incremental";
import type { Get } from "./quality-signals";
import { dailyProducerCensus } from "./quality-snapshot";
import { dailyPublications, dailyJobs, isDailyProducer } from "./quality-daily";

import {
  CapacityError,
  limitsSchema,
  readBytes,
  saveJson,
  boundedBytes,
  reserveStore,
  STORE_BYTES,
  type StorageLimits,
} from "./quality-storage";
export { loadJson, saveJson } from "./quality-storage";
export {
  dailyBranch,
  dailyJobs,
  dailyObservation,
  dailyRuns,
  dailyReservation,
  CATALOG_REASON,
  DAILY_JOB,
  DAILY_UI_JOB,
  DAILY_START_JOB,
  DAILY_PRODUCERS,
  dailyProducerCensus,
  DIAGNOSIS_START_JOB,
  DIAGNOSIS_JOB,
  WRITER_JOB,
  httpDailyPublications,
  downloadReceiptLog,
  transportError,
  type TransportError,
  ReceiptLogUnavailable,
  ReceiptMetadataUnavailable,
} from "./quality-daily";

const DAY_MS = 86400_000;
const SECOND_MS = 1000;
/** Original evidence is published with a seven-day retention (harness-tests.yml). */
export const ORIGINAL_RETENTION_DAYS = 7;
/** The job completed before the originals' retention started; an unknown time never has. */
function beforeOriginalRetention(job: { completed_at?: string | null } | undefined, now: number) {
  const completed = z.iso.datetime().safeParse(job?.completed_at);
  return completed.success && Date.parse(completed.data) < now - ORIGINAL_RETENTION_DAYS * DAY_MS;
}
/**
 * Every producer of the attempt completed before the originals' retention started, so
 * its original bytes are necessarily gone: nothing is left to admit or retry.
 */
export function originalsExpired(jobs: ReturnType<typeof dailyJobs>, now = Date.now()) {
  const producers = jobs.filter((j) => isDailyProducer(j.name) && j.conclusion !== "skipped");
  return producers.length > 0 && producers.every((j) => beforeOriginalRetention(j, now));
}
/**
 * An attempt whose original evidence GitHub will never show again: `unproduced` when
 * its finished run's producers all ended, the complete artifact listing holds no evidence
 * of the attempt and no receipt names any. The entry keeps its pending evidence as the
 * record; the loss is reported on its own row and never makes the observation partial.
 */
type OriginalLost = {
  runId: number;
  attempt: number;
  cause: "unproduced";
};

/** An incomplete read cannot invalidate already-confirmed evidence. */
export class CollectionUnavailable extends Error {
  constructor(readonly reason: "collection-budget" | "collection-unavailable") {
    super(reason);
  }
}

/** Authenticate the predecessor before spending the remaining budget on unrelated logs. */
function restoreCollection(
  get: Get,
  download: Download,
  receipt: ArtifactReceipt,
  options: {
    repo: string;
    branch: string;
    output: string;
    now?: number;
    limits?: StorageLimits;
  },
) {
  if (
    receipt.kind !== "quality-checkpoint" ||
    receipt.source.repo !== options.repo ||
    receipt.source.branch !== options.branch ||
    receipt.source.workflow !== "harness-tests.yml"
  )
    throw new Error("restore-source");
  mkdirSync(dirname(options.output), { recursive: true });
  const temporary = mkdtempSync(join(dirname(options.output), ".quality-restore-"));
  try {
    const restored = retrieveArtifact(
      get,
      download,
      receipt,
      temporary,
      options.now,
      options.limits,
    );
    const { checkpoint } = z
      .object({ checkpoint: checkpointSchema })
      .parse(restored.envelope.payload);
    if (
      checkpoint.repo !== options.repo ||
      checkpoint.branch !== options.branch ||
      checkpoint.isolation !== undefined
    )
      throw new Error("checkpoint-scope");
    return { checkpoint, restoration: "restored" as const };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function ownedCopies(entry: Entry, directory: string, repo: string, maximum: number) {
  const paths: string[] = [];
  for (const evidence of entry.evidence ?? []) {
    const path = join(directory, `${evidence.id}.json`);
    let body: Buffer;
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error("foreign-copy");
      body = readBytes(path, maximum);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const envelope = envelopeSchema.parse(JSON.parse(body.toString("utf8")));
    if (
      hash(body) !== evidence.digest ||
      envelope.kind !== "quality-evidence" ||
      envelope.source.repo !== repo ||
      envelope.source.workflow !== entry.workflow ||
      envelope.source.runId !== entry.runId ||
      envelope.source.attempt !== entry.attempt ||
      envelope.source.branch !== entry.signal?.run?.head_branch ||
      envelope.source.sha !== entry.signal?.run?.head_sha ||
      !entry.signal?.jobs?.some((job) => job.id === envelope.source.jobId)
    )
      throw new Error("foreign-copy");
    paths.push(path);
  }
  return paths;
}

/** Only collection, restoration and persistence; no issue writer or schedule. */
export function collectAndSave(
  get: Get,
  download: Download,
  options: {
    limits?: StorageLimits;
    repo: string;
    branch: string;
    output: string;
    directory: string;
    checkpoint?: unknown;
    restore?: ArtifactReceipt;
    evidence?: ArtifactReceipt[];
    receipts?: Receipt[];
    runId?: number;
    now?: number;
    maxRequests?: number;
    deadline?: number;
  },
) {
  const limits = limitsSchema.parse(options.limits);
  let unavailable = false;
  let requestCount = 0;
  const budget = () => {
    if (
      ++requestCount > (options.maxRequests ?? 2000) ||
      Date.now() > (options.deadline ?? Infinity)
    )
      throw new CollectionUnavailable("collection-budget");
  };
  const request = <T>(operation: () => T): T => {
    budget();
    try {
      return operation();
    } catch (error) {
      unavailable = true;
      if (error instanceof CapacityError) throw error;
      throw new CollectionUnavailable("collection-unavailable");
    }
  };
  const read: Get = (endpoint) => request(() => get(endpoint));
  const fetch: Download = (endpoint) => request(() => download(endpoint));
  const observe = <T>(operation: () => T): T => {
    try {
      return operation();
    } catch (error) {
      unavailable = true;
      throw error;
    }
  };
  let checkpoint = options.checkpoint;
  let restoration: "not-requested" | "restored" | "unavailable" = "not-requested";
  if (options.restore) {
    try {
      checkpoint = restoreCollection(read, fetch, options.restore, options).checkpoint;
      restoration = "restored";
    } catch (error) {
      if (
        error instanceof CapacityError ||
        (error instanceof CollectionUnavailable && error.reason === "collection-budget")
      )
        throw error;
      checkpoint = undefined;
      restoration = "unavailable";
    }
  }
  const receipts: Receipt[] = [];
  const parsedCheckpoint = checkpointSchema.safeParse(checkpoint);
  if (parsedCheckpoint.success) checkpoint = parsedCheckpoint.data;
  const candidates = [
    ...(options.receipts ?? []),
    ...Object.values(parsedCheckpoint.success ? parsedCheckpoint.data.entries : {}).flatMap((e) =>
      e.receipt ? [e.receipt] : [],
    ),
  ];
  for (const candidate of candidates) {
    try {
      if (!candidate.manifest) throw new EvidenceMismatch("unverified-receipt");
      receipts.push(
        manifestReceipt(
          read,
          fetch,
          candidate.manifest.artifact,
          candidate.manifest.inventory,
          options.directory,
          options.now,
          limits,
        ),
      );
    } catch (error) {
      if (error instanceof CapacityError || error instanceof CollectionUnavailable) throw error;
      if (!(error instanceof EvidenceMismatch))
        throw new CollectionUnavailable("collection-unavailable");
      const entry = parsedCheckpoint.success
        ? parsedCheckpoint.data.entries[candidate.key]
        : undefined;
      if (entry) {
        entry.receipt = undefined;
        if (!entry.pending.includes("writer")) entry.pending.push("writer");
      }
    }
  }
  const retirementPaths = (entry: Entry, entries: Record<string, Entry>) => {
    for (const evidence of entry.evidence ?? [])
      if (
        Object.values(entries).some(
          (other) =>
            other !== entry &&
            (!other.receipt || other.pending.length) &&
            other.evidence?.some((ref) => ref.id === evidence.id),
        )
      )
        throw new Error("shared-unconfirmed-copy");
    const paths = ownedCopies(entry, options.directory, options.repo, limits.maxDocumentBytes);
    // The same exact-byte copy is used by diagnosis/writer, never embedded in progress.
    for (const trial of entry.receipt?.manifest?.inventory.trials ?? []) {
      const path = join(options.directory, `${trial.occurrence}-${trial.digest.slice(7, 23)}.json`);
      try {
        if (hash(readBytes(path, limits.maxDocumentBytes)) !== trial.digest)
          throw new Error("foreign-original-copy");
        paths.push(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return paths;
  };
  const order = (jobs: ReturnType<typeof dailyJobs>) =>
    jobs
      .map((job) => ({
        ...job,
        steps: job.steps.filter((step) => step.conclusion !== "success"),
      }))
      .sort((a, b) => a.id - b.id);
  const entryKey = (entry: Entry) =>
    keyFor(options.repo, entry.workflow, entry.runId, entry.attempt);
  const lost = new Map<string, OriginalLost["cause"]>();
  // Entries outside harness-tests.yml whose evidence stage found nothing naming evidence.
  const unnamed = new Set<string>();
  const deferred: Entry[] = [];
  const collected = incremental(read, {
    ...options,
    checkpoint,
    receipts,
    reuseSnapshot: (entry) => {
      if (entry.workflow !== "harness-tests.yml" || options.evidence) return true;
      try {
        return isDeepStrictEqual(
          order(dailyJobs(read, entry.runId, entry.attempt)),
          order(entry.signal?.jobs ?? []),
        );
      } catch {
        return false;
      }
    },
    retire: (entry) => {
      deferred.push(entry);
      return false;
    },
    evidence: (entry) =>
      observe(() => {
        const publications =
          !options.evidence && entry.workflow === "harness-tests.yml"
            ? dailyPublications(read, fetch, entry.runId, entry.attempt, options.branch)
            : [];
        if (
          entry.workflow === "harness-tests.yml" &&
          !isDeepStrictEqual(
            order(dailyJobs(read, entry.runId, entry.attempt)),
            order(entry.signal?.jobs ?? []),
          )
        )
          throw new Error("publication-binding");
        const evidenceReceipts = (options.evidence ?? publications.map((p) => p.receipt)).filter(
          (receipt) =>
            receipt.kind === "quality-evidence" &&
            receipt.source.repo === options.repo &&
            receipt.source.branch === options.branch &&
            receipt.source.workflow === entry.workflow &&
            receipt.source.runId === entry.runId &&
            receipt.source.attempt === entry.attempt &&
            receipt.source.sha === entry.signal?.run?.head_sha,
        );
        const manifest = (entry.receipt ?? receipts.find((r) => r.key === entry.signal?.key))
          ?.manifest;
        if (manifest && entry.workflow === "harness-tests.yml") {
          const census = dailyProducerCensus(entry.signal?.jobs ?? []);
          const actors = census.jobs.map((job) => job.id).sort();
          if (!census.complete || !isDeepStrictEqual(actors, [...manifest.inventory.jobs].sort()))
            throw new Error("unconfirmed-actor-inventory");
        }
        // Outside harness-tests.yml nothing publishes a receipt on its own: an entry that
        // no receipt, reference or acknowledgement points at has no evidence to list. It
        // stays pending it until a receipt is handed in, and that wait, which no read of
        // this collector can end, does not hold the collection open.
        if (
          entry.workflow !== "harness-tests.yml" &&
          !evidenceReceipts.length &&
          !entry.evidence?.length &&
          !entry.receipt
        ) {
          unnamed.add(entryKey(entry));
          return [];
        }
        const observed = listArtifacts(read, options.repo, entry.runId).filter((a) =>
          a.name.startsWith(`quality-evidence-${entry.runId}-${entry.attempt}-`),
        );
        const known = [...(entry.evidence ?? []), ...evidenceReceipts];
        if (observed.some((a) => !known.some((e) => e.id === a.id && e.digest === a.digest))) {
          entry.receipt = undefined;
          throw new Error("unconfirmed-new-evidence");
        }
        if (
          !observed.length &&
          !entry.evidence?.length &&
          !evidenceReceipts.length &&
          publications.some(
            (p) => isDailyProducer(p.job.name) && p.receipt.source.attempt < entry.attempt,
          )
        )
          return null;
        if (
          entry.receipt &&
          entry.evidence?.length &&
          [...observed, ...evidenceReceipts].every((a) =>
            entry.evidence?.some((e) => e.id === a.id && e.digest === a.digest),
          )
        )
          return entry.evidence;
        if (!evidenceReceipts.length) {
          if (
            entry.evidence?.length &&
            !entry.pending.includes("artifact") &&
            entry.evidence.every((ref) => Date.parse(ref.expiresAt) > (options.now ?? Date.now()))
          ) {
            const cached = ownedCopies(
              entry,
              options.directory,
              options.repo,
              limits.maxDocumentBytes,
            );
            if (cached.length === entry.evidence.length) return entry.evidence;
          }
          // A finished run whose producers all ended, with no evidence in its complete
          // listing and none in a receipt, will never show any: the loss is recorded.
          const producers = (entry.signal?.jobs ?? []).filter(
            (job) => isDailyProducer(job.name) && job.conclusion !== "skipped",
          );
          if (
            entry.workflow === "harness-tests.yml" &&
            !observed.length &&
            !entry.evidence?.length &&
            entry.signal?.run?.status === "completed" &&
            producers.every((job) => job.status === "completed")
          ) {
            lost.set(entryKey(entry), "unproduced");
            return [];
          }
          // Legacy artifacts do not pretend to have a trusted manifest.
          listArtifacts(read, options.repo, entry.runId);
          return [];
        }
        const evidence = [...(entry.evidence ?? [])];
        for (const receipt of evidenceReceipts) {
          const { artifact } = retrieveArtifact(
            read,
            fetch,
            receipt,
            options.directory,
            options.now,
            limits,
          );
          const ref = { id: artifact.id, digest: receipt.digest, expiresAt: artifact.expires_at };
          const index = evidence.findIndex((previous) => previous.id === ref.id);
          if (index === -1) evidence.push(ref);
          else evidence[index] = ref;
          // Keep a successful partial acquisition reachable if a later receipt fails.
          entry.evidence = [...evidence];
        }
        return evidence;
      }),
  });
  checkpointSchema.parse(collected.checkpoint);
  const originalLost: OriginalLost[] = [];
  const output = {
    ...collected,
    restoration,
    mode: "production",
    originalLost,
  };
  const outsideWindow = (entry: Entry) =>
    entry.receipt &&
    entry.signal?.run &&
    Date.parse(entry.signal.run.created_at) <
      Math.floor(((options.now ?? Date.now()) - SCAN_WINDOW_DAYS * DAY_MS) / SECOND_MS) * SECOND_MS;
  const refused = (entry: Entry) =>
    collected.summary.missing.push({
      workflow: entry.workflow,
      runId: entry.runId,
      reason: "retirement-incomplete",
    });
  const retirement = new Set<Entry>();
  for (const entry of deferred) {
    try {
      const paths = retirementPaths(entry, collected.checkpoint.entries);
      // A previous successful retirement needs no destructive work. Omit its old
      // row unless its publication progress still needs the confirmation references.
      if (!paths.length && entry.receipt && outsideWindow(entry)) {
        if (entry.publications === undefined)
          delete collected.checkpoint.entries[entry.receipt.key];
      } else retirement.add(entry);
    } catch {
      refused(entry);
    }
  }
  // Persist confirmation and references before any destructive retirement.
  mkdirSync(options.directory, { recursive: true });
  const persist = () => {
    // Include an outside summary as a reservation too; atomic staging needs extra disk.
    reserveStore(
      options.directory,
      options.output,
      boundedBytes(output, limits.maxDocumentBytes).length,
      Math.min(limits.maxStoreBytes, STORE_BYTES),
    );
    saveJson(options.output, output, limits.maxDocumentBytes);
  };
  // One row per attempt whose pending evidence the loss excuses, with its cause.
  for (const entry of Object.values(collected.checkpoint.entries)) {
    const cause = lost.get(entryKey(entry));
    if (cause && entry.pending.includes("artifact"))
      originalLost.push({ runId: entry.runId, attempt: entry.attempt, cause });
  }
  persist();
  for (const entry of retirement) {
    try {
      for (const path of retirementPaths(entry, collected.checkpoint.entries)) unlinkSync(path);
      if (entry.receipt && outsideWindow(entry)) {
        if (entry.publications === undefined)
          delete collected.checkpoint.entries[entry.receipt.key];
      }
    } catch {
      refused(entry);
    }
  }
  if (deferred.length) persist();
  // Only a marker a later read of this collector can clear holds the collection open. The
  // writer's turn is downstream; a lost original, and evidence that nothing names, leave
  // pending evidence no read can fetch.
  const unfetchable = (entry: Entry) =>
    lost.has(entryKey(entry)) || (unnamed.has(entryKey(entry)) && !entry.receipt);
  const blocking = Object.values(collected.checkpoint.entries)
    .filter((entry) =>
      entry.pending.some((p) => p !== "writer" && !(p === "artifact" && unfetchable(entry))),
    )
    .map(({ workflow, runId, attempt, pending }) => ({ workflow, runId, attempt, pending }));
  const incomplete =
    unavailable ||
    restoration === "unavailable" ||
    collected.summary.missing.some((m) => m.reason !== "outside-window") ||
    blocking.length > 0;
  return { code: incomplete ? 1 : 0, output, blocking };
}
/**
 * The envelope a checkpoint file holds. The payload is taken in the form `saveJson` writes,
 * so a property holding `undefined` is a property the file never had. The shape a caller
 * built is not checked here: the schema that reads the file checks it.
 */
export function savedEnvelope(source: Source, payload: unknown): Envelope {
  const saved: unknown = JSON.parse(JSON.stringify(payload));
  return envelopeSchema.parse({ version: 1, kind: "quality-checkpoint", source, payload: saved });
}

export { runSchema } from "./quality-snapshot";
