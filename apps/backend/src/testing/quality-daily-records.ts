import { z } from "zod";
import {
  EvidenceMismatch,
  retrieveArtifact,
  type ArtifactReceipt,
} from "@matchwire/evals/quality-artifacts";
import {
  dailyJobs,
  dailyObservation,
  dailyProducerCensus,
  DIAGNOSIS_JOB,
  httpDailyPublications,
  ORIGINAL_RETENTION_DAYS,
  originalsExpired,
  WRITER_JOB,
} from "@matchwire/evals/quality-collection";
import { inventorySchema, type Inventory } from "@matchwire/evals/quality-outcomes";
import { readRunRange } from "@matchwire/evals/quality-run-reader";
import type { Admission } from "./quality-admission";
import type { collectionTransport } from "./quality-collection-transport";
import { collectDailyInventory, inventoryStartedAt } from "./quality-daily";
import {
  diagnosisDay,
  diagnosisResults,
  inventoryDigest,
  mergeStarts,
  readDiagnosisCheckpoint,
  type DiagnosisCheckpoint,
  type DiagnosisResult,
  type DiagnosisStart,
} from "./quality-diagnosis-checkpoint";
import { settledOutcomes } from "./quality-write-consumer";

const DAY_MS = 86400_000;
const SECOND_MS = 1000;
/** An original lives seven days, so nothing older can be filed; one day more to spare. */
const WINDOW_DAYS = ORIGINAL_RETENTION_DAYS + 1;
/** GitHub reruns a run for 30 days after its first attempt, and lists it by that first day. */
const RERUN_DAYS = 30;

const predecessorSchema = z.object({ id: z.number(), source: z.object({ jobId: z.number() }) });

type Attempt = { runId: number; attempt: number };
type Job = ReturnType<typeof dailyJobs>[number];
type Refusal = Attempt & { job: string; reason: string };
export type DailyTransport = Pick<
  ReturnType<typeof collectionTransport>,
  "get" | "download" | "release" | "check" | "failure" | "phase" | "ownedRequest"
>;
/** One run's evidence that can still be filed, with what later jobs said about it. */
export type DailyRecord = {
  inventory: Inventory;
  /** Each authenticated original by artifact id; a caller never reads it again. */
  originals: Map<number, Admission>;
  born: number;
  /** The last writer that had this record, with or without a document; 0 when none did. */
  triedAt: number;
  /** The newest published diagnosis of each trial, with the start that paid for it. */
  results: Map<string, { result: DiagnosisResult; start: DiagnosisStart }>;
  /** The last writer document, and the trials it settled. */
  writer?: { receipt: ArtifactReceipt; settled: string[] };
};
export type DailyRecords = {
  /** Living, not done and read whole, the oldest first. */
  records: DailyRecord[];
  /** The starts taken on the present JST day. */
  starts: DiagnosisStart[];
  /**
   * `known` when `starts` is the whole truth, `spent` when a diagnosis job of the day ended
   * without saying what it took, `unread` when its document could not be read, `bound` when
   * the limit came before the documents were through.
   */
  today: "known" | "spent" | "unread" | "bound";
  /** The limit that ended the read; what it left is in `unread`. */
  bound?: "deadline" | "request-budget";
  unread: Attempt[];
  /** Only some producers published; their own jobs are red. */
  partial: Attempt[];
  /** Living records whose original or document could not be read. A caller that sees one ends red. */
  refused: Refusal[];
  /** Documents that could not be read. One that passes over a living record is in `refused` too. */
  unreadable: Refusal[];
};

/** A failure in fixed words: a code or a transport verdict, never a message, URL or path. */
export function failureKind(error: unknown) {
  const { reason, message } = (error ?? {}) as { reason?: unknown; message?: unknown };
  const word = [reason, message].find(
    (text) => typeof text === "string" && /^[a-z0-9]{1,32}(?:-[a-z0-9]{1,32}){0,7}$/.test(text),
  );
  return typeof word === "string" ? word : "read-failed";
}

/** The run's own limit ended the read; every other failure answers undefined. */
export function boundOf(transport: Pick<DailyTransport, "check">): DailyRecords["bound"] {
  try {
    transport.check();
    return undefined;
  } catch (error) {
    return failureKind(error) === "request-budget" ? "request-budget" : "deadline";
  }
}

/**
 * The one read of the daily history (ADR-0224). It carries nothing from an earlier run: the
 * window is as long as an original lives, so it does not grow with age. Documents are read
 * newest first, which gives today's starts and lets the first answer about a record win.
 * Originals follow, the oldest record first, so a read that stops has made progress.
 */
export async function readDailyRecords(options: {
  transport: DailyTransport;
  token: string;
  /** The caller's own attempt: its diagnosis job has no document yet. */
  current: Attempt;
  directory: string;
}): Promise<DailyRecords> {
  const { transport, token, current, directory } = options;
  const now = Date.now();
  const observation = dailyObservation(transport.get, true);
  const download = Object.assign(transport.download, { release: transport.release });
  const history: DailyRecords = {
    records: [],
    starts: [],
    today: "known",
    unread: [],
    partial: [],
    refused: [],
    unreadable: [],
  };
  const from = now - WINDOW_DAYS * DAY_MS;
  const day = diagnosisDay(now);
  const endedAt = (job: Job) => (job.completed_at ? Date.parse(job.completed_at) : now);
  /**
   * The receipt a job published, or undefined when it ended without one. A job without steps
   * published nothing whatever the reason, so it owes no further proof of why it never ran.
   */
  const published = async ({ runId, attempt }: Attempt, job: Job) =>
    (
      await httpDailyPublications(
        observation.get,
        token,
        runId,
        attempt,
        "main",
        undefined,
        undefined,
        transport.ownedRequest,
        () => true,
        { ...observation, only: [job.name], complete: () => void transport.check() },
      )
    ).find((publication) => publication.job.id === job.id)?.receipt;
  const refuse = (rows: Refusal[], at: Attempt, job: string, error: unknown) => {
    transport.failure(error);
    // The limit is not a refusal: it throws here and ends the read.
    transport.check();
    rows.push({ ...at, job, reason: failureKind(error) });
  };

  type Said = {
    results: DailyRecord["results"];
    writer?: DailyRecord["writer"];
    triedAt: number;
    readAt: Record<string, number>;
    /** The earlier writer document that the last one could not restore, and so left to others. */
    predecessor?: z.infer<typeof predecessorSchema>;
  };
  const said = new Map<string, Said>();
  const about = (inventory: Inventory) => {
    const key = inventoryDigest(inventory);
    const value: Said = said.get(key) ?? { results: new Map(), triedAt: 0, readAt: {} };
    said.set(key, value);
    return value;
  };
  const key = ({ runId, attempt }: Attempt) => `${runId}:${attempt}`;
  const done = new Set<string>();
  const checkpoints: DiagnosisCheckpoint[] = [];
  const silent: { id: number; job: string; at: number }[] = [];
  const seen = new Set<number>();

  let owed: Attempt[] = [];
  let isEveryDocumentRead = false;
  try {
    transport.phase("listing");
    for (const event of ["schedule", "workflow_dispatch"]) {
      const { runs, complete } = readRunRange(
        transport.get,
        { repo: "matchwire/matchwire", branch: "main", workflow: "harness-tests.yml", event },
        Math.floor((from - RERUN_DAYS * DAY_MS) / SECOND_MS),
        Math.floor(now / SECOND_MS),
      );
      for (const run of runs.filter((r) => Date.parse(r.updated_at) >= from))
        for (let attempt = 1; attempt <= run.run_attempt; attempt++)
          owed.push({ runId: run.id, attempt });
      transport.check();
      if (!complete) throw new Error("listing-incomplete");
    }

    transport.phase("jobs");
    const documents: { at: Attempt; job: Job; jobs: Job[] }[] = [];
    const evidence: { at: Attempt; jobs: Job[] }[] = [];
    for (const at of owed) {
      const jobs = dailyJobs(observation.get, at.runId, at.attempt);
      for (const job of jobs)
        if (
          [DIAGNOSIS_JOB, WRITER_JOB].includes(job.name) &&
          job.conclusion !== "skipped" &&
          endedAt(job) >= from &&
          !(job.name === DIAGNOSIS_JOB && key(at) === key(current))
        )
          documents.push({ at, job, jobs });
      if (dailyProducerCensus(jobs).jobs.length && !originalsExpired(jobs, now))
        evidence.push({ at, jobs });
    }
    documents.sort((a, b) => endedAt(b.job) - endedAt(a.job));
    evidence.sort((a, b) => a.at.runId - b.at.runId || a.at.attempt - b.at.attempt);
    owed = [...documents, ...evidence].map(({ at }) => at);

    transport.phase("documents");
    for (const { at, job, jobs } of documents) {
      const isToday = job.name === DIAGNOSIS_JOB && diagnosisDay(endedAt(job)) === day;
      try {
        const receipt = await published(at, job);
        if (!receipt) {
          if (isToday && history.today === "known") history.today = "spent";
        } else if (seen.has(receipt.id)) {
          // A rerun lists the finished jobs of the earlier attempt again.
        } else if (job.name === DIAGNOSIS_JOB) {
          const checkpoint = readDiagnosisCheckpoint(observation.get, download, receipt, directory);
          checkpoints.push(checkpoint);
          for (const result of diagnosisResults(checkpoint)) {
            const { results, readAt } = about(result.inventory);
            readAt[job.name] ??= endedAt(job);
            const start = checkpoint.starts.find((s) => s.identity === result.start);
            if (start && !results.has(result.diagnosis.occurrence))
              results.set(result.diagnosis.occurrence, { result, start });
          }
          // A writer that ended without a document is known by what it was handed.
          const writer = jobs.find((j) => j.name === WRITER_JOB && j.conclusion !== "skipped");
          if (writer && checkpoint.selected) {
            const value = about(checkpoint.selected);
            value.triedAt = Math.max(value.triedAt, endedAt(writer));
          }
        } else {
          const { payload } = retrieveArtifact(
            observation.get,
            download,
            receipt,
            directory,
          ).envelope;
          const { inventory, result, predecessor } = z
            .object({
              qualityWrite: z.object({
                inventory: inventorySchema,
                result: z.object({ state: z.enum(["pending", "complete"]) }),
                predecessor: predecessorSchema.optional(),
              }),
            })
            .parse(payload).qualityWrite;
          const settled = settledOutcomes(inventory, payload).map((o) => o.occurrence);
          const value = about(inventory);
          value.triedAt = Math.max(value.triedAt, endedAt(job));
          value.readAt[job.name] ??= endedAt(job);
          if (!value.writer || value.predecessor?.id === receipt.id) {
            value.writer ??= { receipt, settled: [] };
            value.writer.settled.push(...settled);
            value.predecessor = predecessor;
          }
          // An attempt has one inventory, so its source names the record.
          if (result.state === "complete") done.add(key(inventory.source));
        }
        if (receipt) seen.add(receipt.id);
      } catch (error) {
        refuse(history.unreadable, at, job.name, error);
        silent.push({ id: job.id, job: job.name, at: endedAt(job) });
        if (isToday) history.today = "unread";
      }
      owed.shift();
    }
    const ofToday = checkpoints.map((c) => ({
      ...c,
      starts: c.starts.filter((s) => s.day === day),
    }));
    history.starts = mergeStarts(ofToday);
    isEveryDocumentRead = true;

    transport.phase("originals");
    for (const { at, jobs } of evidence) {
      if (done.has(key(at))) {
        owed.shift();
        continue;
      }
      const producers = dailyProducerCensus(jobs);
      try {
        const receipts: ArtifactReceipt[] = [];
        for (const job of producers.jobs) {
          const receipt = await published(at, job);
          // A rerun's copy belongs to the attempt that published it.
          if (receipt?.source.attempt === at.attempt) receipts.push(receipt);
        }
        const isWhole = producers.complete && receipts.length === producers.jobs.length;
        if (receipts.length && !isWhole) history.partial.push(at);
        else if (receipts.length) {
          const originals = new Map<number, Admission>();
          const inventory = collectDailyInventory(
            observation.get,
            download,
            receipts,
            directory,
            originals,
          );
          const born = inventoryStartedAt(observation.get, inventory);
          const { readAt, predecessor, ...rest } = about(inventory);
          // The unread document may speak of this record, unless a later one of its kind did.
          // A writer that could not restore an earlier document did not speak for it.
          const isHidden = silent.some(
            (u) =>
              u.id === predecessor?.source.jobId || (u.at >= born && (readAt[u.job] ?? 0) < u.at),
          );
          if (isHidden) throw new Error("document-unread");
          history.records.push({ inventory, originals, born, ...rest });
        }
      } catch (error) {
        // The artifact can expire some minutes before the job's own seven days are over.
        if (!(error instanceof EvidenceMismatch && error.message === "artifact-expired"))
          refuse(history.refused, at, "evidence", error);
      }
      owed.shift();
    }
  } catch (error) {
    history.bound = boundOf(transport);
    if (!history.bound) throw error;
    history.unread = [...new Map(owed.map((at) => [key(at), at])).values()];
    if (!isEveryDocumentRead && history.today !== "unread") history.today = "bound";
  }
  return history;
}
