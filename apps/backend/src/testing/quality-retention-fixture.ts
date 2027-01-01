import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  artifactName,
  hash,
  type Source,
  type Envelope,
  type ArtifactReceipt,
} from "@matchwire/evals/quality-artifacts";
import { TrackerQualityWriter } from "@matchwire/evals/quality-writer";
import { GitHubQualityWriter, GitHubWriterAdapter } from "@matchwire/evals/quality-github-writer";
import {
  config,
  finding,
  operationScope,
  type nativeFixture,
} from "@matchwire/evals/quality-github-fixture";
import { outcomeManifest, type Inventory } from "@matchwire/evals/quality-outcomes";
import { newQualityRecord } from "./quality-record";
import { newDiagnosis, finishDiagnosis } from "./quality-diagnosis";
import { diagnosisDay, inventoryDigest } from "./quality-diagnosis-checkpoint";
import { admitCollected } from "./quality-admission";
export const retentionSha = "a".repeat(40);
export const retentionSource = (runId: number): Source => ({
  repo: config.repository,
  workflow: "harness-tests.yml",
  branch: "main",
  sha: retentionSha,
  runId,
  attempt: 1,
  jobId: runId * 100 + 1,
});
export const retentionCaller = {
  workflowId: 90,
  workflow: "harness-tests.yml",
  branch: "main",
  jobs: ["Quality writer"],
  producerShas: [retentionSha],
};
/** The run that published an original: no writer job ran in it. */
const originalSource = (n: number, sha: string): Source => ({
  ...retentionSource(n),
  workflow: "eval.yml",
  sha,
  runId: 500 + n,
  jobId: 50_000 + n,
});
/** Shared native inputs for evidence verification and child-process CLI traces. */
export function retentionFixture(
  root: string,
  native: ReturnType<typeof nativeFixture>,
  sourceSha = retentionSha,
) {
  const bytes = new Map<number, Buffer>(),
    receipts: ArtifactReceipt[] = [];
  const state = {
    runs: [] as Record<string, unknown>[],
    /** Runs of no writer job; the writer workflow's listing does not hold them. */
    others: [] as Record<string, unknown>[],
    jobs: {} as Record<string, Record<string, unknown>>,
    artifacts: {} as Record<number, unknown[]>,
    downloads: {} as Record<number, string>,
  };
  const run = (runId: number, number = runId) => {
    const time = new Date(Date.now() - (100 - number) * 10000).toISOString();
    const value = {
      id: runId,
      run_number: number,
      run_attempt: 1,
      workflow_id: 90,
      path: ".github/workflows/harness-tests.yml",
      event: "workflow_dispatch",
      head_sha: sourceSha,
      head_branch: "main",
      status: "completed",
      conclusion: "failure",
      created_at: time,
      updated_at: time,
    };
    state.runs.push(value);
    state.jobs[`${runId}/attempts/1`] = {
      id: retentionSource(runId).jobId,
      run_id: runId,
      run_attempt: 1,
      name: "Quality writer",
      status: "completed",
      conclusion: "failure",
      started_at: time,
      completed_at: new Date(Date.parse(time) + 1000).toISOString(),
      steps: [],
    };
    return value;
  };
  const other = (source: Source, name: string, conclusion: string) => {
    const time = new Date(Date.now() - 1000000).toISOString();
    const row = { status: "completed", conclusion };
    state.others = state.others.filter((r) => r.id !== source.runId);
    state.others.push({
      id: source.runId,
      run_number: source.runId,
      run_attempt: 1,
      path: `.github/workflows/${source.workflow}`,
      event: "workflow_dispatch",
      head_sha: source.sha,
      head_branch: "main",
      created_at: time,
      updated_at: time,
      ...row,
    });
    state.jobs[`${source.runId}/attempts/1`] = {
      id: source.jobId,
      run_id: source.runId,
      run_attempt: 1,
      name,
      started_at: time,
      completed_at: new Date(Date.parse(time) + 1000).toISOString(),
      steps: [],
      ...row,
    };
  };
  const publish = (id: number, envelope: Envelope) => {
    const data = Buffer.from(JSON.stringify(envelope)),
      receipt = { id, digest: hash(data), source: envelope.source, kind: envelope.kind };
    bytes.set(id, data);
    receipts.push(receipt);
    const path = join(root, `${id}.json`);
    writeFileSync(path, data);
    state.downloads[id] = path;
    state.artifacts[receipt.source.runId] ??= [];
    state.artifacts[receipt.source.runId]?.push({
      id,
      name: artifactName(receipt.kind, receipt.source),
      size_in_bytes: data.length,
      digest: receipt.digest,
      expired: false,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      workflow_run: {
        id: receipt.source.runId,
        head_sha: sourceSha,
        head_branch: "main",
        repository_id: config.repositoryId,
        head_repository_id: config.repositoryId,
      },
    });
    return receipt;
  };
  const trial = (runId: number) => {
    const src = originalSource(runId, sourceSha),
      { jobId, ...source } = src;
    other(src, "quality", "failure");
    const record = newQualityRecord({
      sourceSha: sourceSha,
      executionSha: sourceSha,
      fixture: {
        version: "party-world-1",
        variant: "new",
        seed: 17,
        clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
      },
      run: { id: "trial", job: "quality", attempt: 1 },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "readback",
      untested: [],
    });
    record.operations.push({
      state: "observed",
      replayable: true,
      observation: "success",
      missing: "none",
      action: {
        actor: "S1",
        tool: "get_job_posting",
        args: {},
        bindings: [],
        captures: [],
        expect: "success",
        checks: ["job-owned"],
      },
      checks: [{ id: "job-owned", status: "violation" }],
    });
    record.termination = "completed";
    const envelope: Envelope = {
      version: 1,
      kind: "quality-evidence",
      source: src,
      payload: {
        version: 1,
        run: { id: src.runId, name: "trial" },
        job: { id: jobId, name: record.run.job },
        record,
      },
    };
    const receipt = publish(runId * 10, envelope),
      original = Buffer.from(JSON.stringify(envelope));
    const inventory: Inventory = {
      version: 1,
      source,
      jobs: [jobId],
      evidence: [receipt],
      trials: [
        { occurrence: record.artifactId, digest: receipt.digest, artifactId: receipt.id, jobId },
      ],
    };
    const input = {
      ...finding(),
      occurrence: record.artifactId,
      originalDigest: receipt.digest,
      sourceSha: sourceSha,
      mainSha: sourceSha,
      cause: {
        identity: hash(Buffer.from(`cause-${runId}`)),
        contract: "job-owned",
        path: "packages/schema/src/example.ts",
        rationale: "saved value differs",
      },
    };
    return { inventory, original, input, receipt };
  };
  const get = (endpoint: string): unknown => {
    if (endpoint === `repos/${config.repository}`)
      return { id: config.repositoryId, default_branch: "main" };
    if (endpoint.includes("/pulls?")) return [];
    if (endpoint.endsWith("/workflows/90"))
      return { id: 90, path: ".github/workflows/harness-tests.yml" };
    if (endpoint.includes("/workflows/90/runs"))
      return { total_count: state.runs.length, workflow_runs: state.runs };
    const n = Number(endpoint.split("/runs/")[1]?.split("/")[0]);
    if (endpoint.includes("/jobs?"))
      return { total_count: 1, jobs: [state.jobs[`${n}/attempts/1`]] };
    if (endpoint.includes("/artifacts?"))
      return {
        total_count: (state.artifacts[n] ?? []).length,
        artifacts: state.artifacts[n] ?? [],
      };
    return [...state.runs, ...state.others].find((r) => r.id === n);
  };
  const download = (endpoint: string) =>
    bytes.get(Number(endpoint.split("/").at(-2))) ?? Buffer.alloc(0);
  const seed = async (t: ReturnType<typeof trial>, directory: string, legacy = false) => {
    mkdirSync(directory, { recursive: true });
    const writer = legacy
      ? new TrackerQualityWriter(
          Object.assign(new GitHubWriterAdapter(native.transport(), config), {
            scope: async () => operationScope,
          }),
          directory,
        )
      : new GitHubQualityWriter(native.transport(), config, directory);
    const result = await writer.run(t.input, t.original);
    if (result.state !== "complete") throw new Error("fixture-writer");
    const manifest = outcomeManifest(t.inventory, [
      {
        occurrence: t.input.occurrence,
        digest: t.input.originalDigest,
        classification: "bug",
        sourceSha: sourceSha,
        mainSha: sourceSha,
        replays: [
          { sha: sourceSha, completedChecks: 1, violations: 1, status: "violation" },
          { sha: sourceSha, completedChecks: 1, violations: 1, status: "violation" },
        ],
        disposition: "native confirmed",
        owner: {
          backend: "github",
          scope: result.scope,
          issueId: result.owner,
          originalReference: result.originalReference,
          originalDigest: result.digest,
          operation: result.operation,
        },
      },
    ]);
    return {
      manifest,
      progress: JSON.parse(
        readFileSync(join(directory, `writer-${result.operation.slice(7)}.json`), "utf8"),
      ),
      result,
    };
  };
  const diagnose = (t: ReturnType<typeof trial>, directory: string) => {
    mkdirSync(directory, { recursive: true });
    const admitted = admitCollected(get, download, t.receipt, directory),
      originalFile = `${t.input.occurrence}-${t.receipt.digest.slice(7, 23)}.json`;
    const diagnosis = newDiagnosis(admitted, originalFile, true);
    diagnosis.mainSha = sourceSha;
    diagnosis.resolvedMainSha = sourceSha;
    diagnosis.attempts = [
      {
        revision: "source",
        result: {
          sha: sourceSha,
          completedChecks: 1,
          violations: [{ operation: 0, contract: "job-owned" }],
          usage: { kind: "unknown" },
          status: "violation",
        },
      },
      {
        revision: "main",
        result: {
          sha: sourceSha,
          completedChecks: 1,
          violations: [{ operation: 0, contract: "job-owned" }],
          usage: { kind: "unknown" },
          status: "violation",
        },
      },
    ];
    const finished = finishDiagnosis(diagnosis);
    writeFileSync(
      join(directory, `diagnosis-${t.input.occurrence}-${sourceSha}.json`),
      JSON.stringify(finished),
    );
    return finished;
  };
  /** What a diagnosis job publishes for a trial whose replays confirmed its cause. */
  const diagnosed = (
    t: ReturnType<typeof trial>,
    diagnosis: ReturnType<typeof finishDiagnosis>,
    startedAt = new Date().toISOString(),
    consumedMs = 1,
  ) => {
    const start = {
      identity: randomUUID(),
      inventory: inventoryDigest(t.inventory),
      occurrence: t.input.occurrence,
      digest: t.receipt.digest,
      startedAt,
      day: diagnosisDay(Date.parse(startedAt)),
      limitMs: 1800000 as const,
      consumedMs,
    };
    return {
      version: 1 as const,
      kind: "diagnosis" as const,
      starts: [start],
      selected: t.inventory,
      result: {
        start: start.identity,
        inventory: t.inventory,
        diagnosis,
        finding: t.input,
        status: "confirmed" as const,
        usage: "unknown" as const,
      },
      pending: [],
    };
  };
  /** The receipt of a diagnosis job's document, in a run that the writer's listing omits. */
  const publishDiagnosis = (t: ReturnType<typeof trial>, n: number, directory: string) => {
    const source = { ...retentionSource(700 + n), sha: sourceSha };
    other(source, "Quality diagnosis", "success");
    return publish(source.runId * 10, {
      version: 1,
      kind: "quality-checkpoint",
      source,
      payload: diagnosed(t, diagnose(t, directory)),
    });
  };
  return {
    state,
    bytes,
    receipts,
    run,
    publish,
    trial,
    get,
    download,
    seed,
    diagnose,
    diagnosed,
    publishDiagnosis,
  };
}
