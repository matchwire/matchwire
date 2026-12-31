import { artifactName, hash, type ArtifactReceipt } from "@matchwire/evals/quality-artifacts";
import type { Inventory } from "@matchwire/evals/quality-outcomes";
import { collectionTransport } from "./quality-collection-transport";
import {
  diagnosisDay,
  inventoryDigest,
  type DiagnosisResult,
} from "./quality-diagnosis-checkpoint";
import { finishDiagnosis } from "./quality-diagnosis";
import { newQualityRecord, type QualityRecord } from "./quality-record";

const BASE = "repos/matchwire/matchwire";
const MINUTE_MS = 60_000;
export const DAY_MS = 86400_000;
const SOURCE_SHA = "a".repeat(40);
const PRODUCERS = ["Quality daily MCP", "Quality daily UI"];

const found = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("fixture-missing");
  return value;
};

type JobInput = {
  name: string;
  conclusion?: string;
  /** What the job uploaded and recorded; without one it ended without a document. */
  payload?: unknown;
};
type Row = Record<string, unknown> & { id: number; name: string; run_attempt: number };

/**
 * GitHub as the daily history sees it: runs, their job rows, receipts in job logs and the raw
 * documents behind them. The real bounded transport reads it, on a clock the test owns.
 */
export function dailyGithub(now: number) {
  const runs: Record<string, unknown>[] = [];
  const rows = new Map<string, Row[]>();
  const artifacts: (Record<string, unknown> & { id: number; run: number })[] = [];
  const bodies = new Map<number, Buffer>();
  const logs = new Map<number, string>();
  const clock = { now, perRequest: 0 };
  /** Answers a path that contains the key with this status instead. */
  const faults = new Map<string, number>();
  const requests: string[] = [];
  let sequence = 1000;

  const json = (value: unknown) => ({ status: 200, body: Buffer.from(JSON.stringify(value)) });
  const answer = (url: URL) => {
    const path = url.pathname.slice(1);
    const [, id, rest] = path.match(/\/actions\/(?:runs|jobs|artifacts)\/(\d+)(.*)$/) ?? [];
    if (url.hostname === "log.test")
      return { status: 200, body: Buffer.from(logs.get(Number(path)) ?? "") };
    if (url.hostname === "blob.test")
      return { status: 200, body: bodies.get(Number(path)) ?? Buffer.alloc(0) };
    if (path === BASE) return json({ id: 1 });
    if (path.endsWith("/runs")) {
      const [from = 0, to = 0] = (url.searchParams.get("created") ?? "")
        .split("..")
        .map((stamp) => Date.parse(stamp));
      const listed = runs.filter(
        (run) =>
          run.event === url.searchParams.get("event") &&
          Date.parse(String(run.created_at)) >= from &&
          Date.parse(String(run.created_at)) <= to,
      );
      return json({ total_count: listed.length, workflow_runs: listed });
    }
    const redirect = { status: 302, body: Buffer.alloc(0) };
    if (rest === "/logs") return { ...redirect, location: `https://log.test/${id}` };
    if (rest === "/zip") return { ...redirect, location: `https://blob.test/${id}` };
    if (rest === "/artifacts") {
      const listed = artifacts.filter((artifact) => artifact.run === Number(id));
      return json({ total_count: listed.length, artifacts: listed });
    }
    const attempt = Number(rest?.match(/^\/attempts\/(\d+)/)?.[1]);
    if (rest?.endsWith("/jobs")) {
      const jobs = rows.get(`${id}:${attempt}`) ?? [];
      return json({ total_count: jobs.length, jobs });
    }
    return json({ ...runs.find((run) => run.id === Number(id)), run_attempt: attempt });
  };

  return {
    clock,
    faults,
    requests,
    bodies,
    rows,
    transport: () =>
      collectionTransport(
        () => clock.now,
        (url) => {
          clock.now += clock.perRequest;
          requests.push(url);
          const fault = [...faults].find(([part]) => url.includes(part));
          return fault ? { status: fault[1], body: Buffer.alloc(0) } : answer(new URL(url));
        },
      ),
    /** A rerun of other jobs: the next attempt lists the finished ones again under new ids. */
    copy(runId: number) {
      const run = found(runs.find((other) => other.id === runId));
      const prior = found(rows.get(`${runId}:${run.run_attempt}`));
      const attempt = Number(run.run_attempt) + 1;
      run.run_attempt = attempt;
      rows.set(
        `${runId}:${attempt}`,
        prior.map((job) => {
          const id = sequence++;
          logs.set(id, logs.get(job.id) ?? "");
          return { ...job, id, run_attempt: attempt };
        }),
      );
    },
    /** One attempt whose jobs ran one after another from `at`; answers each job's receipt. */
    attempt(
      runId: number,
      at: number,
      jobs: JobInput[],
      options: { event?: string; created?: number } = {},
    ) {
      const receipts: Record<string, ArtifactReceipt> = {};
      const attempt = 1;
      const stamp = (offset: number) => new Date(at + offset * MINUTE_MS).toISOString();
      const run = {
        id: runId,
        run_attempt: attempt,
        path: ".github/workflows/harness-tests.yml",
        event: options.event ?? "schedule",
        head_branch: "main",
        head_sha: SOURCE_SHA,
        status: "completed",
        conclusion: "success",
        created_at: new Date(options.created ?? at).toISOString(),
        updated_at: stamp(jobs.length),
      };
      runs.push(run);
      rows.set(
        `${runId}:${attempt}`,
        jobs.map(({ name, conclusion = "success", payload }, index) => {
          const id = sequence++;
          if (payload !== undefined) {
            const kind = PRODUCERS.includes(name) ? "quality-evidence" : "quality-checkpoint";
            const source = {
              repo: "matchwire/matchwire",
              branch: "main",
              workflow: "harness-tests.yml",
              runId,
              attempt,
              jobId: id,
              sha: SOURCE_SHA,
            };
            const bound = typeof payload === "function" ? payload(source) : payload;
            const body = Buffer.from(JSON.stringify({ version: 1, kind, source, payload: bound }));
            const receipt = { id: sequence++, digest: hash(body), kind, source } as const;
            receipts[name] = receipt;
            bodies.set(receipt.id, body);
            logs.set(id, `2026 ${JSON.stringify({ dailyReceipt: 1, receipt })}\n`);
            artifacts.push({
              id: receipt.id,
              run: runId,
              name: artifactName(kind, source),
              size_in_bytes: body.length,
              expired: false,
              expires_at: new Date(
                at + (kind === "quality-evidence" ? 7 : 30) * DAY_MS,
              ).toISOString(),
              digest: receipt.digest,
              workflow_run: {
                id: runId,
                head_sha: SOURCE_SHA,
                head_branch: "main",
                repository_id: 1,
                head_repository_id: 1,
              },
            });
          }
          const published = payload !== undefined;
          return {
            id,
            run_id: runId,
            run_attempt: attempt,
            name,
            status: "completed",
            conclusion,
            started_at: stamp(index),
            completed_at: stamp(index + 1),
            steps:
              conclusion === "skipped"
                ? []
                : [
                    { number: 1, name: "Set up job", status: "completed", conclusion: "success" },
                    {
                      number: 2,
                      name: "Record daily receipt",
                      status: "completed",
                      conclusion: published ? "success" : "skipped",
                    },
                  ],
          };
        }),
      );
      return receipts;
    },
  };
}

/** A producer's original: a running record with no operation, unless the case changes it. */
export const original =
  (change: (record: QualityRecord) => void = () => {}) =>
  (source: ArtifactReceipt["source"]) => {
    const record = newQualityRecord({
      sourceSha: source.sha,
      executionSha: source.sha,
      fixture: {
        version: "party-world-1",
        variant: "new",
        seed: 17,
        clock: { kind: "relative", anchor: new Date(0).toISOString(), offsetMs: 0 },
      },
      run: { id: "trial", job: "producer", attempt: source.attempt },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "readback",
      untested: [],
    });
    change(record);
    return {
      version: 1,
      run: { id: source.runId, name: "trial" },
      job: { id: source.jobId, name: "producer" },
      record,
    };
  };
/** The jobs of a daily run up to its two originals. */
export const producers = (payload: unknown = original()): JobInput[] => [
  { name: "Quality daily start" },
  ...PRODUCERS.map((name) => ({ name, payload })),
];

/** The inventory the reader derives from one attempt's two originals. */
export function inventoryOf(
  github: ReturnType<typeof dailyGithub>,
  receipts: Record<string, ArtifactReceipt>,
): Inventory {
  const evidence = PRODUCERS.map((name) => found(receipts[name]));
  const { jobId: _jobId, ...source } = found(evidence[0]).source;
  return {
    version: 1,
    source,
    jobs: evidence.map((receipt) => receipt.source.jobId),
    evidence,
    trials: evidence.map((receipt) => ({
      occurrence: JSON.parse(found(github.bodies.get(receipt.id)).toString()).payload.record
        .artifactId,
      digest: receipt.digest,
      artifactId: receipt.id,
      jobId: receipt.source.jobId,
    })),
  };
}

/** A start and the settled diagnosis of one trial, as a diagnosis job publishes them. */
export function settledTrial(inventory: Inventory, index: number, at: number) {
  const trial = found(inventory.trials[index]);
  const receipt = found(inventory.evidence.find((e) => e.id === trial.artifactId));
  const mainSha = "c".repeat(40);
  const start = {
    identity: `00000000-0000-4000-8000-${String(receipt.id).padStart(12, "0")}`,
    inventory: inventoryDigest(inventory),
    occurrence: trial.occurrence,
    digest: trial.digest,
    startedAt: new Date(at).toISOString(),
    day: diagnosisDay(at),
    limitMs: 1800000 as const,
    consumedMs: 1000,
  };
  const replay = (sha: string) => ({
    sha,
    status: "passed" as const,
    completedChecks: 1,
    violations: [],
    usage: { kind: "unknown" as const },
  });
  const result: DiagnosisResult = {
    start: start.identity,
    inventory,
    diagnosis: finishDiagnosis({
      version: 1,
      occurrence: trial.occurrence,
      origin: {
        kind: "github",
        artifactId: receipt.id,
        source: receipt.source,
        digest: receipt.digest,
      },
      original: { file: `${receipt.id}.json`, digest: receipt.digest },
      sourceSha: inventory.source.sha,
      discoveryTermination: "completed",
      mainSha,
      resolvedMainSha: mainSha,
      recheckPaths: ["."],
      contracts: [],
      context: "unknown",
      attempts: [
        { revision: "source", result: replay(inventory.source.sha) },
        { revision: "main", result: replay(mainSha) },
      ],
      classification: "pending",
      frequency: { violations: 0, attempts: 0 },
      pending: "none",
      recheck: "retry_pending",
      cleanupParent: null,
    }),
    finding: null,
    status: "no_violation",
    usage: "unknown",
  };
  return { start, result };
}
/** The document of a diagnosis job that had selected these trials of one record. */
export function diagnosisDocument(
  inventory: Inventory | null,
  trials: ReturnType<typeof settledTrial>[] = [],
) {
  return {
    version: 1,
    kind: "diagnosis",
    starts: trials.map(({ start }) => start),
    selected: inventory,
    result: null,
    ...(trials.length
      ? {
          selectedOccurrences: trials.map(({ start }) => start.occurrence),
          results: trials.map(({ result }) => result),
        }
      : {}),
    pending: ["writer"],
  };
}
export const writerDocument = (
  inventory: Inventory,
  state: "pending" | "complete",
  outcomes: unknown[] = [],
) => ({ qualityWrite: { inventory, result: { state, outcomes }, files: {} } });
