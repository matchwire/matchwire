import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  boundedBytes,
  reserveStore,
  saveJson,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { unreplayableReason } from "./quality-admission";
import { collectionTransport } from "./quality-collection-transport";
import { failureKind, readDailyRecords, type DailyRecord } from "./quality-daily-records";
import {
  checkDiagnosisCheckpoint,
  reserveDiagnosis,
  selectDiagnosis,
  type DiagnosisCheckpoint,
  type DiagnosisResult,
  type DiagnosisStart,
} from "./quality-diagnosis-checkpoint";
import { diagnoseRevisions } from "./quality-revisions";

/**
 * The diagnosis job's first step (ADR-0224): it reads the history once, with the GitHub token
 * alone, and leaves one record for the replay step in a local file. What it could not read makes
 * the step red after the file is written, so the readable record is still replayed and filed.
 */
const REUSE_CHECK_BUDGET_MS = 30_000;

await using transport = collectionTransport(Date.now, undefined, true);
await using _report = {
  [Symbol.asyncDispose]: async () => {
    await transport[Symbol.asyncDispose]();
    console.log(JSON.stringify(transport.report()));
  },
};
const attempt = z.coerce.number().int().positive();
let stage = "environment";
try {
  // The records, the starts and the tracker are those of main; a run elsewhere has none.
  if (process.env.GITHUB_REF_NAME !== "main") throw new Error("branch-not-main");
  const current = {
    runId: attempt.parse(process.env.GITHUB_RUN_ID),
    attempt: attempt.parse(process.env.GITHUB_RUN_ATTEMPT),
  };
  const directory = mkdtempSync(join(tmpdir(), "quality-select-"));
  stage = "read";
  const history = await readDailyRecords({
    transport,
    token: process.env.GH_TOKEN ?? "",
    current,
    directory,
  });
  stage = "selection";
  const waiting: object[] = [];
  const unreplayable: object[] = [];
  const payload: DiagnosisCheckpoint = {
    version: 1,
    kind: "diagnosis",
    starts: [],
    selected: null,
    result: null,
    pending: ["no-admitted-candidate"],
    restore: null,
  };

  /** The last diagnosis of a trial, republished while current main still bears it out. */
  const reuse = async (record: DailyRecord, artifactId: number, occurrence: string) => {
    const previous = record.results.get(occurrence);
    const original = record.originals.get(artifactId);
    if (!original) throw new Error("original-missing");
    if (!previous) return undefined;
    // A bug whose cause was not confirmed is not settled: only a new start can settle it.
    const { diagnosis: prior, finding } = previous.result;
    if (prior.pending !== "none" || (prior.classification === "bug" && !finding)) return undefined;
    const { diagnosis, reused } = await diagnoseRevisions(original, {
      repository: resolve("../.."),
      directory,
      databaseUrl: "",
      budgetMs: REUSE_CHECK_BUDGET_MS,
      existing: prior,
      reuseOnly: true,
    });
    // Without current main there was no comparison, and a start must not answer for that.
    if (diagnosis.pending === "deadline" || !diagnosis.resolvedMainSha)
      throw new Error("reuse-check-failed");
    return reused
      ? { start: previous.start, result: { ...previous.result, diagnosis, status: "reused" } }
      : undefined;
  };

  // A record whose writer failed goes behind the others and comes back.
  const turn = ({ born, triedAt }: DailyRecord) => Math.max(born, triedAt);
  for (const record of history.records.sort((a, b) => turn(a) - turn(b))) {
    const { inventory, writer } = record;
    const { runId, attempt: runAttempt } = inventory.source;
    const starts: DiagnosisStart[] = [];
    const taken: DiagnosisStart[] = [];
    const results: DiagnosisResult[] = [];
    const occurrences: string[] = [];
    // The starts of one run carry one time: its trials share one 30 minutes.
    const now = Date.now();
    let isWaiting = false;
    for (const trial of inventory.trials) {
      if (writer?.settled.includes(trial.occurrence)) continue;
      const original = record.originals.get(trial.artifactId);
      const reason = original && unreplayableReason(original.record);
      if (reason) {
        unreplayable.push({ runId, attempt: runAttempt, jobId: trial.jobId, reason });
        continue;
      }
      occurrences.push(trial.occurrence);
      const reused = await reuse(record, trial.artifactId, trial.occurrence);
      if (reused) {
        starts.push(reused.start);
        results.push(reused.result);
        continue;
      }
      // Today's starts only: yesterday's bind nothing, and today's are not taken twice.
      const start = reserveDiagnosis(
        inventory,
        [...history.starts, ...taken],
        history.today === "known",
        now,
        trial.occurrence,
      );
      if (start) starts.push(start);
      if (start && !history.starts.includes(start)) taken.push(start);
      isWaiting ||= !start;
    }
    if (!occurrences.length) continue;
    if (isWaiting) {
      waiting.push({ runId, attempt: runAttempt });
      continue;
    }
    payload.starts = starts;
    payload.restore = writer?.receipt ?? null;
    payload.pending = [];
    selectDiagnosis(payload, inventory, occurrences, results);
    break;
  }

  stage = "document";
  const selection = checkDiagnosisCheckpoint(JSON.parse(JSON.stringify(payload)));
  const file = join(directory, "selection.json");
  reserveStore(directory, file, boundedBytes(selection).length, STORE_BYTES);
  saveJson(file, selection);
  appendFileSync(z.string().parse(process.env.GITHUB_OUTPUT), `file=${file}\n`);
  const { bound, today, unread, partial, refused, unreadable } = history;
  // A record that waits only because a document of today could not be read was passed over too.
  const isHeldUnread = today === "unread" && waiting.length > 0;
  if (refused.length || isHeldUnread) process.exitCode = 1;
  const selected = payload.selected && {
    runId: payload.selected.source.runId,
    attempt: payload.selected.source.attempt,
    trials: payload.starts.length,
  };
  console.log(
    JSON.stringify({
      selected,
      today: { starts: history.starts.length, state: today },
      ...(bound ? { bound, unread } : {}),
      ...{ waiting, unreplayable, partial, refused, unreadable },
    }),
  );
} catch (error) {
  transport.failure(error);
  console.log(JSON.stringify({ state: "failed", stage, reason: failureKind(error) }));
  process.exitCode = 1;
}
