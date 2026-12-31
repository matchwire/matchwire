import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  artifactName,
  hash,
  type ArtifactReceipt,
  type Envelope,
} from "@matchwire/evals/quality-artifacts";
import { findingSchema } from "@matchwire/evals/quality-writer";
import { manifestReceipt, type Inventory } from "@matchwire/evals/quality-outcomes";
import { collectAndSave, saveJson } from "@matchwire/evals/quality-collection";
import { newQualityRecord } from "./testing/quality-record";
import { uiOriginal } from "./testing/quality-replayability-fixture";
import { newDiagnosis, finishDiagnosis } from "./testing/quality-diagnosis";
import {
  inventoryDigest,
  diagnosisDay,
  reserveDiagnosis,
} from "./testing/quality-diagnosis-checkpoint";
import { admitCollected } from "./testing/quality-admission";
import { writeInventory } from "./testing/quality-write-inventory";
import { writeDiagnosed } from "./testing/quality-write";
import type { Admission } from "./testing/quality-admission";
import { collectDailyInventory } from "./testing/quality-daily";
import {
  GitHubQualityWriter,
  githubOperationFor,
  type GitHubProgress,
} from "@matchwire/evals/quality-github-writer";
import {
  completion,
  config,
  nativeFixture,
  operationScope,
} from "@matchwire/evals/quality-github-fixture";
const GITHUB_ORIGIN = "https://github.com/matchwire/matchwire.git";
const replay = vi.hoisted(() => vi.fn());
vi.mock("./testing/quality-revisions", () => ({ diagnoseRevisions: replay }));
const roots: string[] = [];
afterEach(() => {
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
  vi.clearAllMocks();
});
function fixture(
  daily = false,
  scheduled = false,
  paired = false,
  twoTrials = !daily,
  // The second trial's original is a UI discovery that stopped on its budget.
  secondUnreplayable = false,
) {
  const repository = mkdtempSync(join(tmpdir(), "quality-inventory-"));
  roots.push(repository);
  const git = (args: string[]) =>
    execFileSync("git", ["-C", repository, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Quality"]);
  git(["config", "user.email", "quality@example.invalid"]);
  writeFileSync(join(repository, "contract.ts"), "export const persisted=true;\n");
  git(["add", "contract.ts"]);
  git(["-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture"]);
  const sha = git(["rev-parse", "HEAD"]),
    directory = join(repository, "evidence"),
    now = Date.now();
  mkdirSync(directory);
  const source = {
    repo: daily ? "matchwire/matchwire" : "test/repo",
    branch: "main",
    workflow: daily ? "harness-tests.yml" : "eval.yml",
    runId: 7,
    attempt: 1,
    sha,
  };
  const records = (twoTrials ? [11, 12] : [11]).map((jobId) => {
    const record = newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: {
        version: "party-world-1",
        variant: "new",
        seed: 17,
        clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
      },
      run: { id: "trial", job: `job-${jobId}`, attempt: 1 },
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
    return record;
  });
  const stopped = secondUnreplayable ? uiOriginal(sha, "budget_stop") : undefined;
  const occurrences = records.map((record, n) =>
    n === 1 && stopped ? stopped.trialId : record.artifactId,
  );
  const envelopes: Envelope[] = records.map((record, n) => ({
    version: 1,
    kind: "quality-evidence",
    source: { ...source, jobId: 11 + n },
    payload: {
      version: 1,
      run: { id: 7, name: "trial" },
      job: { id: 11 + n, name: record.run.job },
      ...(n === 1 && stopped
        ? { record: JSON.parse(JSON.stringify(stopped)), trialId: stopped.trialId }
        : { record }),
    },
  }));
  const bytes = new Map<number, Buffer>(
    envelopes.map((e, n) => [50 + n, Buffer.from(JSON.stringify(e))]),
  );
  const receipts: ArtifactReceipt[] = envelopes.map((envelope, n) => ({
    id: 50 + n,
    digest: hash(bytes.get(50 + n)!),
    kind: envelope.kind,
    source: envelope.source,
  }));
  const inventory: Inventory = {
    version: 1,
    source,
    jobs: twoTrials ? [11, 12] : [11],
    evidence: receipts,
    trials: receipts.map((receipt, n) => ({
      occurrence: occurrences[n]!,
      digest: receipt.digest,
      artifactId: receipt.id,
      jobId: receipt.source.jobId,
    })),
  };
  const all = [...receipts];
  const run = (id: number) => ({
    id,
    run_attempt: 1,
    path: `.github/workflows/${id === 7 ? source.workflow : "harness-tests.yml"}`,
    event: id === 7 && (!daily || scheduled) ? "schedule" : "workflow_dispatch",
    head_branch: "main",
    head_sha: sha,
    status: "completed",
    conclusion: "failure",
    created_at: new Date(now - 1000).toISOString(),
    updated_at: new Date(now).toISOString(),
  });
  let diagnosisJob = "Quality diagnosis";
  const jobs = (runId: number) =>
    (runId === 7
      ? twoTrials
        ? [11, 12]
        : [11]
      : paired
        ? runId === 8
          ? [13, 17]
          : [14, 15, 16]
        : [13]
    ).map((id) => ({
      id,
      run_id: runId,
      run_attempt: 1,
      name:
        paired && id >= 14
          ? {
              14: "Quality diagnosis start",
              15: "Quality diagnosis",
              16: "Quality writer",
              17: "Quality writer",
            }[id]
          : runId === 8
            ? diagnosisJob
            : daily
              ? "Quality daily MCP"
              : "eval",
      status: "completed",
      conclusion: "failure",
      steps: [],
      started_at: new Date(now + (runId - 9) * 1000).toISOString(),
      completed_at: new Date(now + (runId - 9) * 1000).toISOString(),
    }));
  const get = (endpoint: string): unknown => {
    if (endpoint === `repos/${source.repo}`) return { id: 1, default_branch: "main" };
    if (endpoint.includes("/workflows/"))
      return {
        total_count:
          endpoint.includes(`/${source.workflow}/`) && endpoint.includes(`event=${run(7).event}`)
            ? 1
            : 0,
        workflow_runs:
          endpoint.includes(`/${source.workflow}/`) && endpoint.includes(`event=${run(7).event}`)
            ? [run(7)]
            : [],
      };
    const runId =
      paired && endpoint.includes("/runs/9/") ? 9 : endpoint.includes("/runs/8/") ? 8 : 7;
    if (endpoint.includes("/jobs?")) return { total_count: jobs(runId).length, jobs: jobs(runId) };
    if (endpoint.includes("/artifacts?")) {
      const rows = all
        .filter((a) => a.source.runId === runId)
        .map((receipt) => ({
          id: receipt.id,
          name: artifactName(receipt.kind, receipt.source),
          size_in_bytes: bytes.get(receipt.id)!.length,
          expired: false,
          expires_at: new Date(now + 86400_000).toISOString(),
          digest: receipt.digest,
          workflow_run: {
            id: runId,
            head_sha: sha,
            head_branch: "main",
            repository_id: 1,
            head_repository_id: 1,
          },
        }));
      return { total_count: rows.length, artifacts: rows };
    }
    if (endpoint.includes("/actions/runs/")) return run(runId);
    return { total_count: 0, artifacts: [], jobs: [], workflow_runs: [] };
  };
  const download = (endpoint: string) => bytes.get(Number(endpoint.split("/").at(-2)))!;
  let pending = false,
    nonbug = false;
  replay.mockImplementation(async (admission: Admission) => {
    const diagnosis = newDiagnosis(
      admission,
      `${admission.occurrence}-${admission.evidence.digest.slice(7, 23)}.json`,
      false,
    );
    diagnosis.mainSha = sha;
    diagnosis.resolvedMainSha = sha;
    diagnosis.attempts = ["source", "main"].map((revision) => ({
      revision: revision as "source" | "main",
      result: {
        sha,
        status: nonbug ? ("passed" as const) : ("violation" as const),
        completedChecks: 1,
        violations: nonbug ? [] : [{ operation: 0, contract: "job-owned" as const }],
        usage: { kind: "unknown" as const },
      },
    }));
    return { diagnosis: finishDiagnosis(diagnosis) };
  });
  const writer = {
    recover: vi.fn(async (_input: { occurrence: string }) => ({ state: "absent" as const })),
    inspect: vi.fn(async () => ({ state: "ready" as const, owners: [] as string[] })),
    run: vi.fn(async (finding: Parameters<GitHubQualityWriter["run"]>[0], original: Buffer) => {
      if ("kind" in finding) throw new Error("not-product");
      expect(hash(original)).toBe(finding.originalDigest);
      return pending
        ? { state: "pending" as const, reason: "readback" }
        : completion(finding, occurrences.indexOf(finding.occurrence));
    }),
  };
  const causes = Object.fromEntries(
    records.map((qualityRecord) => [
      qualityRecord.artifactId,
      {
        cause: {
          identity: hash(Buffer.from(qualityRecord.artifactId)),
          contract: "job-owned",
          path: "contract.ts",
          rationale: "confirmed",
        },
        expected: "persisted",
        actual: "changed",
      },
    ]),
  );
  const options = {
    repository,
    directory,
    databaseUrl: "",
    repo: source.repo,
    writer,
    get,
    download,
    causes,
    existingPrs: async () => [],
  };
  return {
    inventory,
    options,
    writer,
    bytes,
    all,
    get,
    download,
    now,
    directory,
    sha,
    git,
    setDiagnosisJob: (name: string) => {
      diagnosisJob = name;
    },
    setPending: () => {
      pending = true;
    },
    setNonbug: () => {
      nonbug = true;
    },
  };
}
test.each(["complete", "lost-upload", "missing-original", "full-container"])(
  "GitHub native writer through inventory retains exact assets and no deletion: %s",
  async (mode) => {
    const f = fixture(),
      service = nativeFixture();
    const writer = () => new GitHubQualityWriter(service.transport(), config, f.directory);
    if (mode === "lost-upload") service.lose.add("upload");
    if (mode === "full-container")
      service.assets.push({
        id: 999,
        name: "foreign.json",
        size: 64 * 1024 * 1024,
        state: "uploaded",
        created_at: new Date(0).toISOString(),
        url: "https://api.github.com/repos/test/repo/releases/assets/999",
      });
    let result = await writeInventory(f.inventory, { ...f.options, writer: writer() });
    if (mode === "full-container") {
      expect(result.state).toBe("pending");
    } else {
      if (mode === "lost-upload") {
        expect(result.state).toBe("pending");
        result = await writeInventory(f.inventory, { ...f.options, writer: writer() });
      }
      expect(result.state).toBe("complete");
      if (result.state !== "complete") throw new Error("fixture");
      expect(result.manifest.outcomes.map((o) => o.owner)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            backend: "github",
            scope: operationScope,
            originalReference: "github-asset:11:22:301",
          }),
        ]),
      );
      expect(service.issues).toHaveLength(2);
      const before = service.calls.filter((c) => c === "upload").length;
      if (mode === "missing-original") service.contents.set(301, Buffer.from("corrupt"));
      const resumed = await writeInventory(f.inventory, { ...f.options, writer: writer() });
      expect(resumed.state).toBe(mode === "missing-original" ? "pending" : "complete");
      expect(service.calls.filter((c) => c === "upload")).toHaveLength(before);
    }
    expect(service.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
  },
);
test("A1: normal collection admits the complete producer inventory and refuses missing, extra or mismatched evidence", () => {
  const inventoryFixture = fixture(true),
    receipt = inventoryFixture.inventory.evidence[0]!;
  expect(
    collectDailyInventory(
      inventoryFixture.get,
      inventoryFixture.download,
      receipt,
      inventoryFixture.directory,
    ),
  ).toEqual(inventoryFixture.inventory);
  for (const patch of [
    { source: { ...receipt.source, jobId: 99 } },
    { digest: `sha256:${"b".repeat(64)}` },
    { source: { ...receipt.source, sha: "c".repeat(40) } },
  ])
    expect(() =>
      collectDailyInventory(
        inventoryFixture.get,
        inventoryFixture.download,
        { ...receipt, ...patch },
        inventoryFixture.directory,
      ),
    ).toThrow();
  inventoryFixture.all.push(receipt);
  expect(() =>
    collectDailyInventory(
      inventoryFixture.get,
      inventoryFixture.download,
      receipt,
      inventoryFixture.directory,
    ),
  ).toThrow();
  inventoryFixture.all.splice(0);
  expect(() =>
    collectDailyInventory(
      inventoryFixture.get,
      inventoryFixture.download,
      receipt,
      inventoryFixture.directory,
    ),
  ).toThrow();
});
test.each(["create", "comment"])(
  "latest nonbug acknowledges only settled historical %s intent",
  async (boundary) => {
    const f = fixture(),
      service = nativeFixture();
    service.lose.add(boundary);
    const options = {
      ...f.options,
      writer: new GitHubQualityWriter(service.transport(), config, f.directory),
    };
    expect((await writeInventory(f.inventory, options)).state).toBe("pending");
    const paths = readdirSync(f.directory).filter((p) => p.startsWith("writer-"));
    const findings = paths.map(
      (p) => JSON.parse(readFileSync(join(f.directory, p), "utf8")).finding,
    );
    const before = service.calls.filter((c) => c === "upload" || c.startsWith("POST /repos"));
    f.setNonbug();
    const result = await writeInventory(f.inventory, options);
    expect(result.state).toBe(boundary === "comment" ? "complete" : "pending");
    if (result.state === "complete")
      expect(
        result.manifest.outcomes.every(
          (o) => o.owner === null && o.classification === "no_violation",
        ),
      ).toBe(true);
    else
      expect(result.pending).toContainEqual({
        occurrence: f.inventory.trials[0]!.occurrence,
        reason: "writer-continuation-required",
      });
    expect(service.calls.filter((c) => c === "upload" || c.startsWith("POST /repos"))).toEqual(
      before,
    );
    expect(
      paths.map((p) => JSON.parse(readFileSync(join(f.directory, p), "utf8")).finding),
    ).toEqual(findings);
  },
);

test("a record passed twice, the second time without what the first run saved, files one Issue and one evidence comment", async () => {
  const f = fixture(false, false, false, false);
  const tracker = nativeFixture();
  const pass = async (store: string) => {
    const directory = join(f.options.repository, store);
    mkdirSync(directory);
    const writer = new GitHubQualityWriter(tracker.transport(), config, directory);
    const result = await writeInventory(f.inventory, { ...f.options, directory, writer });
    expect(result.state, JSON.stringify(result)).toBe("complete");
  };
  await pass("first-run");
  await pass("next-run");
  expect(tracker.issues).toHaveLength(1);
  expect(tracker.comments).toHaveLength(1);
  expect(tracker.assets).toHaveLength(1);
});

test.each(["scripted", "native"])("%s writer: complete manifest", async (kind) => {
  const inventoryFixture = fixture();
  const service = nativeFixture(),
    native = new GitHubQualityWriter(service.transport(), config, inventoryFixture.directory);
  const writer =
    kind === "scripted"
      ? inventoryFixture.writer
      : {
          inspect: native.inspect.bind(native),
          recover: native.recover.bind(native),
          run: async (...args: Parameters<GitHubQualityWriter["run"]>) => {
            const result = await native.run(...args);
            inventoryFixture.setNonbug();
            return result;
          },
        };
  const result = await writeInventory(inventoryFixture.inventory, {
    ...inventoryFixture.options,
    writer,
  });
  expect(result.state).toBe("complete");
  if (result.state !== "complete") throw Error("pending");
  if (kind === "scripted") expect(inventoryFixture.writer.run).toHaveBeenCalledTimes(2);
  else {
    expect(service.issues).toHaveLength(1);
    expect(result.manifest.outcomes[1]?.owner).toBeNull();
  }
  expect(replay).toHaveBeenCalledTimes(2);
  expect(new Set(result.manifest.outcomes.map((o) => o.owner?.issueId)).size).toBe(2);
  const source = {
    ...inventoryFixture.inventory.source,
    workflow: "harness-tests.yml",
    runId: 8,
    jobId: 13,
  };
  const envelope: Envelope = {
    version: 1,
    kind: "quality-checkpoint",
    source,
    payload: { outcomeManifest: result.manifest },
  };
  const original = Buffer.from(JSON.stringify(envelope));
  inventoryFixture.bytes.set(60, original);
  const receipt: ArtifactReceipt = {
    id: 60,
    digest: hash(original),
    source,
    kind: "quality-checkpoint",
  };
  inventoryFixture.all.push(receipt);
  const confirmed = manifestReceipt(
    inventoryFixture.get,
    inventoryFixture.download,
    receipt,
    inventoryFixture.inventory,
    inventoryFixture.directory,
    inventoryFixture.now,
  );
  const collected = collectAndSave(inventoryFixture.get, inventoryFixture.download, {
    repo: "test/repo",
    branch: "main",
    directory: inventoryFixture.directory,
    output: join(inventoryFixture.directory, "checkpoint.json"),
    now: inventoryFixture.now,
    evidence: inventoryFixture.inventory.evidence,
    receipts: [confirmed],
  });
  expect(
    collected.output.checkpoint.entries[confirmed.key]?.receipt,
    JSON.stringify(collected.output.summary),
  ).toEqual(confirmed);
});
test("AC6: malformed sibling is rejected before mutation; pending sibling produces no manifest", async () => {
  const inventoryFixture = fixture(),
    invalid = structuredClone(inventoryFixture.inventory);
  invalid.trials[1]!.occurrence = invalid.trials[0]!.occurrence;
  await expect(writeInventory(invalid, inventoryFixture.options)).rejects.toThrow();
  expect(inventoryFixture.writer.run).not.toHaveBeenCalled();
  inventoryFixture.setPending();
  const result = await writeInventory(inventoryFixture.inventory, inventoryFixture.options);
  expect(result.state).toBe("pending");
  expect(result).not.toHaveProperty("manifest");
  const saved = readdirSync(inventoryFixture.directory).find((n) => n.startsWith("inventory-"))!;
  expect(JSON.parse(readFileSync(join(inventoryFixture.directory, saved), "utf8"))).toMatchObject({
    state: "pending",
  });
});
test("AC6: terminal nonbugs create no Issues and persisted outcomes contain no complete records", async () => {
  const inventoryFixture = fixture();
  inventoryFixture.setNonbug();
  const result = await writeInventory(inventoryFixture.inventory, {
    ...inventoryFixture.options,
    causes: {},
  });
  expect(result.state).toBe("complete");
  expect(inventoryFixture.writer.run).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain('"operations"');
  expect(JSON.stringify(result)).not.toContain('"fixture"');
});

async function diagnosedFixture() {
  const inventoryFixture = fixture(true),
    evidenceReceipt = inventoryFixture.inventory.evidence[0]!;
  const admission = admitCollected(
    inventoryFixture.get,
    inventoryFixture.download,
    evidenceReceipt,
    inventoryFixture.directory,
  );
  const diagnosis = (await replay(admission)).diagnosis;
  const start = {
    identity: admission.occurrence,
    inventory: inventoryDigest(inventoryFixture.inventory),
    occurrence: admission.occurrence,
    digest: evidenceReceipt.digest,
    startedAt: new Date().toISOString(),
    day: diagnosisDay(Date.now()),
    limitMs: 1800000,
    consumedMs: 1,
  };
  const result = {
    start: start.identity,
    inventory: inventoryFixture.inventory,
    diagnosis: diagnosis,
    finding: {
      version: 1,
      occurrence: diagnosis.occurrence,
      repository: inventoryFixture.inventory.source.repo,
      originalDigest: diagnosis.original.digest,
      sourceSha: diagnosis.sourceSha,
      mainSha: diagnosis.mainSha,
      ...inventoryFixture.options.causes[diagnosis.occurrence],
      frequency: diagnosis.frequency,
    },
    status: "success",
    usage: 42,
  };
  const source = { ...evidenceReceipt.source, runId: 8, jobId: 13 };
  const envelope = {
    version: 1,
    kind: "quality-checkpoint",
    source,
    payload: {
      version: 1,
      kind: "diagnosis",
      starts: [start],
      selected: inventoryFixture.inventory,
      result,
      pending: ["writer"],
    },
  };
  const diagnosisReceipt: ArtifactReceipt = {
    id: 60,
    digest: hash(Buffer.from(JSON.stringify(envelope))),
    kind: "quality-checkpoint",
    source,
  };
  inventoryFixture.all.push(diagnosisReceipt);
  const save = () => {
    const bytes = Buffer.from(JSON.stringify(envelope));
    diagnosisReceipt.digest = hash(bytes);
    inventoryFixture.bytes.set(60, bytes);
  };
  save();
  replay.mockClear();
  replay.mockImplementation(async (_a, replayOptions) => {
    expect(replayOptions).toMatchObject({ reuseOnly: true, databaseUrl: "" });
    return { diagnosis: replayOptions.existing, reused: true };
  });
  const { causes: _causes, ...options } = inventoryFixture.options;
  return {
    ...inventoryFixture,
    envelope,
    save,
    options: { ...options, diagnoses: [diagnosisReceipt] },
  };
}
test("W1: authenticated producer result reaches the existing writer with reuse-only and exact original bytes", async () => {
  const checkpointFixture = await diagnosedFixture();
  expect((await writeInventory(checkpointFixture.inventory, checkpointFixture.options)).state).toBe(
    "complete",
  );
  expect(replay).toHaveBeenCalledOnce();
  expect(checkpointFixture.writer.run).toHaveBeenCalledOnce();
  Object.assign(checkpointFixture.envelope.payload.result, { finding: null });
  checkpointFixture.save();
  expect(
    await writeInventory(checkpointFixture.inventory, {
      ...checkpointFixture.options,
      directory: join(checkpointFixture.directory, "unconfirmed"),
    }),
  ).toMatchObject({
    state: "pending",
    pending: [{ reason: "cause-unconfirmed" }],
  });
  expect(checkpointFixture.writer.run).toHaveBeenCalledOnce();
});
test.each(["job", "digest", "source", "occurrence", "inventory", "sha", "fixture", "duplicate"])(
  "W1: %s mismatch refuses every mutation",
  async (mode) => {
    const checkpointFixture = await diagnosedFixture();
    if (mode === "job") checkpointFixture.setDiagnosisJob("Quality diagnosis start");
    if (mode === "source") checkpointFixture.options.diagnoses[0]!.source.branch = "foreign";
    if (mode === "digest")
      checkpointFixture.options.diagnoses[0]!.digest = `sha256:${"0".repeat(64)}`;
    if (mode === "occurrence")
      checkpointFixture.envelope.payload.result.diagnosis.occurrence = crypto.randomUUID();
    if (mode === "inventory")
      checkpointFixture.envelope.payload.result.inventory = {
        ...checkpointFixture.inventory,
        jobs: [99],
      };
    if (mode === "sha")
      checkpointFixture.envelope.payload.result.diagnosis.mainSha = "c".repeat(40);
    if (mode === "fixture") checkpointFixture.envelope.payload.kind = "isolated-diagnosis-proof";
    if (mode === "duplicate")
      checkpointFixture.options.diagnoses.push(checkpointFixture.options.diagnoses[0]!);
    if (!["digest", "source"].includes(mode)) checkpointFixture.save();
    await expect(
      writeInventory(checkpointFixture.inventory, checkpointFixture.options),
    ).rejects.toThrow();
    expect(checkpointFixture.writer.run).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
  },
);
test("W1/W3: stale, absent, and incomplete diagnoses retain pending without a manifest", async () => {
  const checkpointFixture = await diagnosedFixture();
  replay.mockResolvedValue({
    diagnosis: checkpointFixture.envelope.payload.result.diagnosis,
    reused: false,
  });
  expect(
    await writeInventory(checkpointFixture.inventory, checkpointFixture.options),
  ).toMatchObject({
    state: "pending",
    pending: [{ reason: "diagnosis-stale" }],
  });
  expect(
    await writeInventory(checkpointFixture.inventory, {
      ...checkpointFixture.options,
      diagnoses: [],
    }),
  ).toMatchObject({
    state: "pending",
    pending: [{ reason: "diagnosis-missing" }],
  });
  expect(checkpointFixture.writer.run).not.toHaveBeenCalled();
});

function carriedFixture(secondUnreplayable = false) {
  const f = fixture(true, true, true, true, secondUnreplayable);
  writeFileSync(join(f.options.repository, "later.ts"), "export const later=true;\n");
  f.git(["add", "later.ts"]);
  f.git(["-c", "core.hooksPath=/dev/null", "commit", "-m", "main moved"]);
  const laterSha = f.git(["rev-parse", "HEAD"]);
  const publish = (id: number, runId: number, jobId: number, payload: unknown) => {
    const source = { ...f.inventory.source, runId, jobId };
    const bytes = Buffer.from(
      JSON.stringify({ version: 1, kind: "quality-checkpoint", source, payload }),
    );
    const receipt: ArtifactReceipt = {
      id,
      source,
      kind: "quality-checkpoint",
      digest: hash(bytes),
    };
    f.bytes.set(id, bytes);
    f.all.push(receipt);
    return receipt;
  };
  const diagnosed = (n: number, mainSha: string, settled: boolean | "untested" = true) => {
    const admission = admitCollected(f.get, f.download, f.inventory.evidence[n]!, f.directory);
    const diagnosis = newDiagnosis(
      admission,
      `${admission.occurrence}-${admission.evidence.digest.slice(7, 23)}.json`,
      false,
    );
    diagnosis.mainSha = diagnosis.resolvedMainSha = mainSha;
    // An unsettled diagnosis stopped after its source revision, or replayed both revisions
    // without being able to check either.
    const untested = settled === "untested";
    diagnosis.attempts = (settled ? [f.sha, mainSha] : [f.sha]).map((sha, attempt) => ({
      revision: attempt ? ("main" as const) : ("source" as const),
      result: {
        sha,
        status: untested ? ("untested" as const) : ("violation" as const),
        completedChecks: untested ? 8 : 1,
        violations: untested ? [] : [{ operation: 0, contract: "job-owned" as const }],
        usage: { kind: "unknown" as const },
      },
    }));
    const start = {
      identity: randomUUID(),
      inventory: inventoryDigest(f.inventory),
      occurrence: admission.occurrence,
      digest: admission.evidence.digest,
      startedAt: new Date().toISOString(),
      day: diagnosisDay(Date.now()),
      limitMs: 1800000,
      consumedMs: 1,
    };
    const result = {
      start: start.identity,
      inventory: f.inventory,
      diagnosis: finishDiagnosis(diagnosis),
      finding:
        settled === true
          ? {
              version: 1,
              occurrence: admission.occurrence,
              repository: f.inventory.source.repo,
              originalDigest: admission.evidence.digest,
              sourceSha: f.sha,
              mainSha,
              ...f.options.causes[admission.occurrence],
              frequency: diagnosis.frequency,
            }
          : null,
      status: "success",
      usage: 42,
    };
    return { start, result, occurrence: admission.occurrence };
  };
  const diagnose = (n: number, id: number, runId: number, jobId: number, mainSha: string) => {
    const { start, result, occurrence } = diagnosed(n, mainSha);
    return publish(id, runId, jobId, {
      version: 1,
      kind: "diagnosis",
      starts: [start],
      selected: f.inventory,
      selectedOccurrence: occurrence,
      result,
      pending: ["writer"],
    });
  };
  /** Run 9's diagnosis job answering both trials of the record in its one publication. */
  const listed = (
    id: number,
    settled: [boolean | "untested", boolean],
    mainSha: string | [string, string] = f.sha,
  ) => {
    f.all.splice(f.all.indexOf(diagnoses[1]), 1);
    const both = settled.map((value, n) =>
      diagnosed(n, typeof mainSha === "string" ? mainSha : mainSha[n]!, value),
    );
    return publish(id, 9, 15, {
      version: 1,
      kind: "diagnosis",
      starts: both.map((b) => b.start),
      selected: f.inventory,
      result: null,
      selectedOccurrences: both.map((b) => b.occurrence),
      results: both.map((b) => b.result),
      pending: ["writer"],
    });
  };
  const [first, second] = f.inventory.trials.map((t) => t.occurrence) as [string, string];
  // Run 8 diagnosed the first trial on the record's main; run 9 the second after main moved.
  const diagnoses = [diagnose(0, 60, 8, 13, f.sha), diagnose(1, 61, 9, 15, laterSha)] as const;
  // The consumer's check of fetched main: the first trial's diagnosis no longer equals it.
  const moveMain = () => {
    replay.mockClear();
    replay.mockImplementation(async (admission: Admission, replayOptions) => ({
      diagnosis: replayOptions.existing,
      reused: admission.occurrence !== first,
    }));
  };
  replay.mockImplementation(async (_a, replayOptions) => ({
    diagnosis: replayOptions.existing,
    reused: true,
  }));
  const { causes, ...options } = f.options;
  return {
    ...f,
    options,
    causes,
    first,
    second,
    laterSha,
    diagnoses,
    diagnosed,
    listed,
    moveMain,
    /** The occurrences the tracker writer was asked to write, in order. */
    ran: () =>
      f.writer.run.mock.calls.map(([finding]) => (finding as { occurrence?: string }).occurrence),
    /** A writer job's publication of a result: run 8's (job 17) or run 9's (job 16). */
    publication: (id: number, result: unknown, runId = 8, jobId = 17) =>
      publish(id, runId, jobId, { qualityWrite: { inventory: f.inventory, result, files: {} } }),
    publish,
  };
}
test("a trial with no diagnosis whose original no replay can run is pending under its own word, beside a settled one", async () => {
  const f = carriedFixture(true);
  const result = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[0]],
  });
  expect(result).toMatchObject({
    state: "pending",
    outcomes: [{ occurrence: f.first, mainSha: f.sha }],
    pending: [{ occurrence: f.second, reason: "original-unreplayable:discovery-incomplete" }],
  });
  expect(f.ran()).toEqual([f.first]);
});
test("a settled outcome is carried from the writer's own publication and completes the record when the second diagnosis arrives after main moved", async () => {
  const f = carriedFixture();
  const earlier = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[0]],
  });
  expect(earlier).toMatchObject({
    state: "pending",
    outcomes: [{ occurrence: f.first, mainSha: f.sha }],
    pending: [{ occurrence: f.second, reason: "diagnosis-missing" }],
  });
  if (earlier.state !== "pending") throw new Error("fixture");
  expect(f.writer.run).toHaveBeenCalledOnce();
  f.writer.run.mockClear();
  f.writer.recover.mockClear();
  f.moveMain();
  const later = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [...f.diagnoses],
    settled: f.publication(70, earlier),
  });
  if (later.state !== "complete") throw new Error(JSON.stringify(later));
  expect(later.manifest.outcomes).toEqual([
    earlier.outcomes[0],
    expect.objectContaining({ occurrence: f.second, mainSha: f.laterSha }),
  ]);
  expect(f.laterSha).not.toBe(f.sha);
  // The carried trial asks for no equivalence check, no replay and no tracker write.
  expect(replay.mock.calls.map(([admission]) => admission.occurrence)).toEqual([f.second]);
  expect(f.ran()).toEqual([f.second]);
  expect(f.writer.recover).toHaveBeenCalledTimes(2);
});
test("one publication answering both trials completes the record with reuse-only checks", async () => {
  const f = carriedFixture();
  const result = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.listed(62, [true, true])],
  });
  if (result.state !== "complete") throw new Error(JSON.stringify(result));
  expect(result.manifest.outcomes.map((o) => o.occurrence)).toEqual([f.first, f.second]);
  expect(f.ran()).toEqual([f.first, f.second]);
  expect(replay.mock.calls.map(([admission, o]) => [admission.occurrence, o.reuseOnly])).toEqual([
    [f.first, true],
    [f.second, true],
  ]);
});
async function withFetchedMain(
  f: ReturnType<typeof carriedFixture>,
  body: (gitCalls: string[][], exits: { args: string[]; code: number | null }[]) => Promise<void>,
  blobless?: string,
) {
  const repository = blobless ?? f.options.repository;
  if (!blobless) f.git(["remote", "add", "origin", GITHUB_ORIGIN]);
  // The writer's own git, which no test double wraps, is held to the same reach.
  else vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  const childProcess =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const gitCalls: string[][] = [],
    exits: { args: string[]; code: number | null }[] = [];
  vi.doMock("node:child_process", () => ({
    ...childProcess,
    spawn: (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      if (command !== "git") return childProcess.spawn(command, args, options as never);
      const asked = args;
      gitCalls.push(asked);
      if (args[2] === "fetch")
        args = blobless
          ? // Only this fetch is served, by the fixture and under the checkout's own filter.
            ["-c", `url.file://${f.options.repository}.insteadOf=${GITHUB_ORIGIN}`, ...args]
          : args.map((arg) => (arg === "origin" ? repository : arg));
      const child = childProcess.spawn(
        command,
        args,
        (blobless
          ? { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } }
          : options) as never,
      );
      child.once("exit", (code) => exits.push({ args: asked, code }));
      return child;
    },
  }));
  vi.resetModules();
  try {
    const actual = await vi.importActual<typeof import("./testing/quality-revisions")>(
      "./testing/quality-revisions",
    );
    replay.mockImplementation((input, options) =>
      actual.diagnoseRevisions(input, { ...options, temporaryParent: repository }),
    );
    await body(gitCalls, exits);
  } finally {
    vi.unstubAllEnvs();
    vi.doUnmock("node:child_process");
    vi.resetModules();
  }
}
function bloblessCheckout(f: ReturnType<typeof carriedFixture>) {
  f.git(["config", "uploadpack.allowFilter", "true"]);
  const checkout = mkdtempSync(join(tmpdir(), "quality-blobless-"));
  roots.push(checkout);
  const git = (args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(["clone", "--quiet", "--filter=blob:none", `file://${f.options.repository}`, checkout]);
  git(["-C", checkout, "remote", "set-url", "origin", GITHUB_ORIGIN]);
  return { checkout, git: (args: string[]) => git(["-C", checkout, ...args]) };
}
/** Commits one file on the fixture's main and returns the new revision. */
function land(f: ReturnType<typeof carriedFixture>, path: string, content: string) {
  mkdirSync(join(f.options.repository, path, ".."), { recursive: true });
  writeFileSync(join(f.options.repository, path), content);
  f.git(["add", path]);
  f.git(["-c", "core.hooksPath=/dev/null", "commit", "-m", path]);
  return f.git(["rev-parse", "HEAD"]);
}
const stalePair = (f: ReturnType<typeof carriedFixture>) => ({
  state: "pending",
  outcomes: [],
  pending: [
    { occurrence: f.first, reason: "diagnosis-stale" },
    { occurrence: f.second, reason: "diagnosis-stale" },
  ],
});
test("AC5/AC3/AC4: the writer's own run files a bug at the diagnosed revision after code landed; another run, no run and a rewritten main keep it stale", async () => {
  const f = carriedFixture();
  const both = f.listed(62, [true, true], f.laterSha);
  // Main moves past the diagnosed revision and no longer holds the cause's file.
  f.git(["rm", "-q", "contract.ts"]);
  f.git(["-c", "core.hooksPath=/dev/null", "commit", "-m", "cause file removed"]);
  const movedSha = f.git(["rev-parse", "HEAD"]);
  await withFetchedMain(f, async (gitCalls) => {
    const write = (name: string, runId?: number) =>
      writeInventory(f.inventory, {
        ...f.options,
        directory: join(f.directory, name),
        diagnoses: [both],
        ...(runId ? { publicationSource: { runId } } : {}),
      });
    expect(await write("outside")).toEqual({ ...stalePair(f), inventory: f.inventory });
    expect(await write("other-run", 8)).toEqual({ ...stalePair(f), inventory: f.inventory });
    expect(f.writer.run).not.toHaveBeenCalled();
    gitCalls.length = 0;
    const result = await write("same-run", 9);
    if (result.state !== "complete") throw new Error(JSON.stringify(result));
    expect(result.manifest.outcomes).toEqual([
      expect.objectContaining({ occurrence: f.first, classification: "bug", mainSha: f.laterSha }),
      expect.objectContaining({ occurrence: f.second, classification: "bug", mainSha: f.laterSha }),
    ]);
    // One filing per trial, naming the revision the diagnosis replayed, whose tree holds the file.
    expect(
      f.writer.run.mock.calls.map(([finding]) => {
        const { occurrence, mainSha, cause } = finding as {
          occurrence: string;
          mainSha: string;
          cause: { path: string };
        };
        return [occurrence, mainSha, cause.path];
      }),
    ).toEqual([
      [f.first, f.laterSha, "contract.ts"],
      [f.second, f.laterSha, "contract.ts"],
    ]);
    expect(() => f.git(["cat-file", "-e", `${movedSha}:contract.ts`])).toThrow();
    expect(
      JSON.parse(
        readFileSync(
          join(f.directory, "same-run", `diagnosis-${f.first}-${f.laterSha}.json`),
          "utf8",
        ),
      ),
    ).toMatchObject({ mainSha: f.laterSha, resolvedMainSha: movedSha });
    expect(gitCalls.some((args) => args.includes("--is-ancestor"))).toBe(true);
    expect(gitCalls.some((args) => args.includes("diff-tree") || args.includes("worktree"))).toBe(
      false,
    );
    // Main is replaced by a history that never held the diagnosed revision.
    const rewritten = f.git([
      "commit-tree",
      f.git(["rev-parse", "HEAD^{tree}"]),
      "-m",
      "rewritten",
    ]);
    f.git(["update-ref", "refs/heads/main", rewritten]);
    // A checkout that never saw the old main fetches the new one, so ancestry is what decides.
    f.git(["update-ref", "-d", "refs/remotes/origin/main"]);
    f.writer.run.mockClear();
    expect(await write("rewritten", 9)).toEqual({ ...stalePair(f), inventory: f.inventory });
    expect(f.git(["rev-parse", "refs/remotes/origin/main"])).toBe(rewritten);
    expect(f.writer.run).not.toHaveBeenCalled();
    expect(gitCalls.some((args) => args.includes("worktree"))).toBe(false);
  });
}, 60000);
test("a diagnosis that replayed both revisions untested keeps its trial pending as incomplete, not stale, beside a settled one", async () => {
  const f = carriedFixture();
  const both = f.listed(62, ["untested", true], f.laterSha);
  await withFetchedMain(f, async () => {
    const result = await writeInventory(f.inventory, {
      ...f.options,
      diagnoses: [both],
      publicationSource: { runId: 9 },
    });
    // Main still holds the diagnosed revision: nothing about the revisions disagrees.
    expect(f.git(["rev-parse", "HEAD"])).toBe(f.laterSha);
    expect(result).toMatchObject({
      state: "pending",
      outcomes: [{ occurrence: f.second, classification: "bug", mainSha: f.laterSha }],
      pending: [{ occurrence: f.first, reason: "diagnosis-incomplete" }],
    });
    expect(f.ran()).toEqual([f.second]);
  });
}, 60000);
test("one publication whose two trials read different mains settles each at its own after code landed", async () => {
  const f = carriedFixture();
  const both = f.listed(62, [true, true], [f.sha, f.laterSha]);
  writeFileSync(join(f.options.repository, "contract.ts"), "export const persisted=false;\n");
  f.git(["add", "contract.ts"]);
  f.git(["-c", "core.hooksPath=/dev/null", "commit", "-m", "execution input"]);
  await withFetchedMain(f, async () => {
    const result = await writeInventory(f.inventory, {
      ...f.options,
      diagnoses: [both],
      publicationSource: { runId: 9 },
    });
    if (result.state !== "complete") throw new Error(JSON.stringify(result));
    expect(result.manifest.outcomes.map((o) => [o.occurrence, o.mainSha])).toEqual([
      [f.first, f.sha],
      [f.second, f.laterSha],
    ]);
    expect(f.ran()).toEqual([f.first, f.second]);
  });
}, 60000);
test("a checkout holding no other revision's blobs reuses another run's diagnosis across documentation and keeps it stale across code", async () => {
  const f = carriedFixture();
  const blobless = bloblessCheckout(f);
  // After the checkout, main gains the diagnosed revision and then documentation only.
  const diagnosedSha = land(f, "contract.ts", "export const persisted=false;\n");
  land(f, "README.md", "documentation only\n");
  // Nested ones are left out only when each comparison descends into their directories.
  land(f, "packages/nested/README.md", "documentation only\n");
  land(f, "docs/note.md", "documentation only\n");
  const both = f.listed(62, [true, true], diagnosedSha);
  await withFetchedMain(
    f,
    async (gitCalls, exits) => {
      const write = (name: string) =>
        writeInventory(f.inventory, {
          ...f.options,
          repository: blobless.checkout,
          directory: join(f.directory, name),
          diagnoses: [both],
          publicationSource: { runId: 8 },
        });
      const reused = await write("documentation");
      if (reused.state !== "complete") throw new Error(JSON.stringify(reused));
      expect(reused.manifest.outcomes.map((o) => [o.occurrence, o.mainSha])).toEqual([
        [f.first, diagnosedSha],
        [f.second, diagnosedSha],
      ]);
      expect(f.ran()).toEqual([f.first, f.second]);
      // The checkout read the diagnosed revision's tree and still cannot read its file.
      expect(blobless.git(["ls-tree", "--name-only", diagnosedSha])).toContain("contract.ts");
      expect(() => blobless.git(["cat-file", "-e", `${diagnosedSha}:contract.ts`])).toThrow();
      const compared = () => exits.filter(({ args }) => args.includes("--quiet"));
      expect(compared().map(({ code }) => code)).toEqual([0, 0, 0, 0]);
      const movedSha = land(f, "contract.ts", "export const persisted=null;\n");
      gitCalls.length = exits.length = 0;
      f.writer.run.mockClear();
      expect(await write("code")).toEqual({ ...stalePair(f), inventory: f.inventory });
      expect(blobless.git(["rev-parse", "refs/remotes/origin/main"])).toBe(movedSha);
      expect(f.writer.run).not.toHaveBeenCalled();
      // Each trial's comparison answered "changed" (1), never a failed read of a blob (128).
      expect(compared().map(({ args, code }) => [args[args.indexOf("--") - 1], code])).toEqual([
        [movedSha, 0],
        [movedSha, 1],
        [movedSha, 0],
        [movedSha, 1],
      ]);
      expect(gitCalls.some((args) => args.includes("worktree"))).toBe(false);
    },
    blobless.checkout,
  );
}, 60000);
test("a cause is written only when the diagnosed revision's tree holds its path as a file", async () => {
  const f = carriedFixture();
  land(f, "only/handler.ts", "export const handled=true;\n");
  const mainSha = land(f, "only/other.ts", "export const other=true;\n");
  const admission = admitCollected(f.get, f.download, f.inventory.evidence[0]!, f.directory);
  const { result } = f.diagnosed(0, mainSha);
  const write = (path: string) =>
    writeDiagnosed(admission, result.diagnosis, {
      ...f.options,
      attribute: async () => ({
        ...f.causes[admission.occurrence]!.cause,
        path,
        expected: "persisted",
        actual: "changed",
      }),
    });
  // A missing path, a directory, a directory named so that git lists its files, a prefix, and
  // a file spelled another way than its tree entry.
  for (const path of [
    "missing.ts",
    "only",
    "only/",
    "only/.",
    "only/handler.ts/",
    "contract.t",
    "./only/handler.ts",
  ])
    await expect(write(path), path).rejects.toThrow("cause-contract-mismatch");
  expect(f.writer.inspect).not.toHaveBeenCalled();
  expect(f.writer.run).not.toHaveBeenCalled();
  expect(await write("only/handler.ts")).toMatchObject({ state: "complete" });
  expect(f.writer.run).toHaveBeenCalledOnce();
});
test("only a diagnosis published by the writer's own run number is checked as its own, after the producer binding", async () => {
  const f = carriedFixture();
  const marks = async (runId?: number) => {
    replay.mockClear();
    await writeInventory(f.inventory, {
      ...f.options,
      directory: join(f.directory, `run-${runId}`),
      diagnoses: [...f.diagnoses],
      ...(runId ? { publicationSource: { runId } } : {}),
    });
    return replay.mock.calls.map(([admission, o]) => [admission.occurrence, o.sameRun]);
  };
  // Run 8 published the first trial's diagnosis and run 9 the second's.
  expect(await marks(9)).toEqual([
    [f.first, false],
    [f.second, true],
  ]);
  expect(await marks(8)).toEqual([
    [f.first, true],
    [f.second, false],
  ]);
  for (const other of [10, undefined])
    expect(await marks(other)).toEqual([
      [f.first, false],
      [f.second, false],
    ]);
  // A publication of the same run number that its diagnosis job did not publish is refused first.
  f.setDiagnosisJob("Quality daily collection");
  replay.mockClear();
  await expect(
    writeInventory(f.inventory, {
      ...f.options,
      directory: join(f.directory, "unbound"),
      diagnoses: [...f.diagnoses],
      publicationSource: { runId: 8 },
    }),
  ).rejects.toThrow("diagnosis-producer-binding");
  expect(replay).not.toHaveBeenCalled();
});
test("a trial answered by two publications takes the one whose diagnosis job completed later, in either listed order", async () => {
  const f = carriedFixture();
  // Run 8 answered the first trial alone on the record's main; run 9 answers both after
  // main moved, so the first trial's main SHA tells which publication was taken.
  const [alone] = f.diagnoses;
  // The later publication holds the smaller receipt id: time decides, never the id.
  const both = f.listed(59, [true, true], f.laterSha);
  const mainOf = async (diagnoses: ArtifactReceipt[]) => {
    const result = await writeInventory(f.inventory, {
      ...f.options,
      directory: join(f.directory, diagnoses.map((d) => d.id).join("-")),
      diagnoses,
    });
    if (result.state !== "complete") throw new Error(JSON.stringify(result));
    return result.manifest.outcomes.map((o) => o.mainSha);
  };
  expect(await mainOf([alone, both])).toEqual([f.laterSha, f.laterSha]);
  expect(await mainOf([both, alone])).toEqual([f.laterSha, f.laterSha]);
  // When one of the two has no readable completion time the pair has no order and is refused.
  const timeless = (endpoint: string): unknown => {
    const response = f.options.get(endpoint) as { jobs?: object[] };
    return response.jobs && endpoint.includes("/runs/8/")
      ? { ...response, jobs: response.jobs.map((job) => ({ ...job, completed_at: null })) }
      : response;
  };
  await expect(
    writeInventory(f.inventory, { ...f.options, get: timeless, diagnoses: [both, alone] }),
  ).rejects.toThrow("diagnosis-inventory-members");
  await expect(
    writeInventory(f.inventory, { ...f.options, get: timeless, diagnoses: [alone, both] }),
  ).rejects.toThrow("diagnosis-inventory-members");
  expect(
    (await writeInventory(f.inventory, { ...f.options, get: timeless, diagnoses: [both] })).state,
  ).toBe("complete");
  // The same publication named twice is no later publication.
  await expect(
    writeInventory(f.inventory, { ...f.options, diagnoses: [both, both] }),
  ).rejects.toThrow("diagnosis-inventory-members");
});
test("a publication with one settled and one unsettled result settles the one and keeps the other pending", async () => {
  const f = carriedFixture();
  const result = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.listed(62, [false, true])],
  });
  expect(result).toMatchObject({
    state: "pending",
    outcomes: [{ occurrence: f.second }],
    pending: [{ occurrence: f.first }],
  });
  expect(f.ran()).toEqual([f.second]);
});
test.each(["digest", "occurrence", "source", "malformed"])(
  "a restored outcome with a foreign %s is dropped and its trial needs a diagnosis equal to main",
  async (mode) => {
    const f = carriedFixture();
    const earlier = await writeInventory(f.inventory, {
      ...f.options,
      diagnoses: [f.diagnoses[0]],
    });
    if (earlier.state !== "pending") throw new Error("fixture");
    const outcome = structuredClone(earlier.outcomes[0]!) as Record<string, unknown>;
    if (mode === "digest") outcome.digest = `sha256:${"0".repeat(64)}`;
    if (mode === "occurrence") outcome.occurrence = randomUUID();
    if (mode === "source") outcome.sourceSha = f.laterSha;
    if (mode === "malformed") delete outcome.replays;
    const settled = f.publication(70, { ...earlier, outcomes: [outcome] });
    f.writer.run.mockClear();
    f.moveMain();
    expect(
      await writeInventory(f.inventory, { ...f.options, diagnoses: [...f.diagnoses], settled }),
    ).toMatchObject({
      state: "pending",
      outcomes: [{ occurrence: f.second }],
      pending: [{ occurrence: f.first, reason: "diagnosis-stale" }],
    });
    expect(
      await writeInventory(f.inventory, { ...f.options, diagnoses: [f.diagnoses[1]], settled }),
    ).toMatchObject({
      state: "pending",
      pending: [{ occurrence: f.first, reason: "diagnosis-missing" }],
    });
    expect(f.ran().every((occurrence) => occurrence === f.second)).toBe(true);
  },
);
test("a carried bug outcome still recovers saved intent, and a pending recovery withholds it and the manifest", async () => {
  const f = carriedFixture();
  const earlier = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[0]],
  });
  if (earlier.state !== "pending") throw new Error("fixture");
  expect(earlier.outcomes[0]!.owner).not.toBeNull();
  const settled = f.publication(70, earlier);
  f.writer.run.mockClear();
  f.writer.recover.mockClear();
  f.moveMain();
  f.writer.recover.mockImplementationOnce(
    async () => ({ state: "pending", reason: "readback" }) as never,
  );
  const withheld = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [...f.diagnoses],
    settled,
  });
  // The trial is pending in this run, and its settled outcome is still published for the next.
  expect(withheld).toEqual({
    state: "pending",
    inventory: f.inventory,
    outcomes: [earlier.outcomes[0], expect.objectContaining({ occurrence: f.second })],
    pending: [{ occurrence: f.first, reason: "readback" }],
  });
  expect(withheld).not.toHaveProperty("manifest");
  expect(f.writer.recover.mock.calls.map(([input]) => input.occurrence)).toEqual([
    f.first,
    f.second,
  ]);
  expect(f.ran()).toEqual([f.second]);
});
test("a still-pending publication keeps the carried outcome, so a third run completes from it", async () => {
  const f = carriedFixture();
  const earlier = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[0]],
  });
  if (earlier.state !== "pending") throw new Error("fixture");
  f.moveMain();
  const waiting = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[0]],
    settled: f.publication(70, earlier),
  });
  expect(waiting).toEqual({
    state: "pending",
    inventory: f.inventory,
    outcomes: earlier.outcomes,
    pending: [{ occurrence: f.second, reason: "diagnosis-missing" }],
  });
  expect(replay).not.toHaveBeenCalled();
  const third = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[1]],
    settled: f.publication(71, waiting, 9, 16),
  });
  if (third.state !== "complete") throw new Error(JSON.stringify(third));
  expect(third.manifest.outcomes[0]).toEqual(earlier.outcomes[0]);
  expect(third.manifest.outcomes.map((o) => o.mainSha)).toEqual([f.sha, f.laterSha]);
});
test.each(["recovery", "signal", "deadline"])(
  "a run stopped by its %s on a carried trial still publishes the settled outcome",
  async (mode) => {
    const f = carriedFixture();
    const earlier = await writeInventory(f.inventory, {
      ...f.options,
      diagnoses: [f.diagnoses[0]],
    });
    if (earlier.state !== "pending") throw new Error("fixture");
    const settled = f.publication(70, earlier);
    f.writer.run.mockClear();
    f.moveMain();
    if (mode === "recovery")
      f.writer.recover.mockImplementationOnce(async () => {
        throw new Error("tracker unavailable");
      });
    const stopped = await writeInventory(f.inventory, {
      ...f.options,
      diagnoses: [...f.diagnoses],
      settled,
      ...(mode === "signal" ? { signal: AbortSignal.abort() } : {}),
      ...(mode === "deadline" ? { budgetMs: 0 } : {}),
    });
    if (stopped.state !== "pending") throw new Error(JSON.stringify(stopped));
    expect(stopped.outcomes[0]).toEqual(earlier.outcomes[0]);
    expect(stopped.pending[0]).toEqual({ occurrence: f.first, reason: "trial-unconfirmed" });
    // The next run restores that publication and completes without diagnosing the first trial again.
    f.moveMain();
    const next = await writeInventory(f.inventory, {
      ...f.options,
      diagnoses: [...f.diagnoses],
      settled: f.publication(71, stopped, 9, 16),
    });
    if (next.state !== "complete") throw new Error(JSON.stringify(next));
    expect(next.manifest.outcomes[0]).toEqual(earlier.outcomes[0]);
    expect(replay.mock.calls.map(([admission]) => admission.occurrence)).not.toContain(f.first);
  },
);
test("a carried outcome the manifest refuses keeps the record pending by name instead of throwing", async () => {
  const f = carriedFixture();
  const earlier = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[0]],
  });
  if (earlier.state !== "pending") throw new Error("fixture");
  // Schema-valid, yet no manifest admits an owner on a trial that found no violation.
  const refused = { ...earlier.outcomes[0]!, classification: "no_violation" };
  f.moveMain();
  const result = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [...f.diagnoses],
    settled: f.publication(70, { ...earlier, outcomes: [refused, refused] }),
  });
  expect(result).toEqual({
    state: "pending",
    inventory: f.inventory,
    // The repeated entry is read once.
    outcomes: [refused, expect.objectContaining({ occurrence: f.second })],
    pending: [
      { occurrence: f.first, reason: "settled-outcome-mismatch:nonbug-owner-or-violation" },
    ],
  });
});
test("a manifest refusal with nothing carried is the run's own and still throws", async () => {
  const f = carriedFixture();
  f.writer.run.mockImplementation(async (finding) => {
    if ("kind" in finding) throw new Error("not-product");
    return { ...completion(finding), digest: `sha256:${"0".repeat(64)}` };
  });
  await expect(
    writeInventory(f.inventory, { ...f.options, diagnoses: [...f.diagnoses] }),
  ).rejects.toThrow();
});
test("the manifest keeps the record's trial order when the second trial settled first", async () => {
  const f = carriedFixture();
  const earlier = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[1]],
  });
  expect(earlier).toMatchObject({
    state: "pending",
    outcomes: [{ occurrence: f.second }],
    pending: [{ occurrence: f.first, reason: "diagnosis-missing" }],
  });
  const later = await writeInventory(f.inventory, {
    ...f.options,
    diagnoses: [f.diagnoses[0]],
    settled: f.publication(70, earlier),
  });
  if (later.state !== "complete") throw new Error(JSON.stringify(later));
  expect(later.manifest.outcomes.map((o) => o.occurrence)).toEqual([f.first, f.second]);
});
test.each(["job", "branch", "repo", "workflow", "kind", "inventory", "causes"])(
  "settled outcomes are refused before any mutation when the %s is not the consumer's own writer publication",
  async (mode) => {
    const f = carriedFixture();
    const earlier = await writeInventory(f.inventory, {
      ...f.options,
      diagnoses: [f.diagnoses[0]],
    });
    f.writer.run.mockClear();
    f.writer.recover.mockClear();
    const settled =
      mode === "job"
        ? f.publication(70, earlier, 9, 14)
        : mode === "inventory"
          ? f.publish(70, 8, 17, {
              qualityWrite: {
                inventory: { ...f.inventory, jobs: [...f.inventory.jobs].reverse() },
                result: earlier,
                files: {},
              },
            })
          : f.publication(70, earlier);
    if (mode === "branch") settled.source.branch = "foreign";
    if (mode === "repo") settled.source.repo = "other/repo";
    if (mode === "workflow") settled.source.workflow = "eval.yml";
    if (mode === "kind") settled.kind = "quality-evidence";
    await expect(
      writeInventory(f.inventory, {
        ...f.options,
        ...(mode === "causes" ? { causes: f.causes } : { diagnoses: [...f.diagnoses] }),
        settled,
      }),
    ).rejects.toThrow(
      mode === "causes"
        ? "settled-consumer-only"
        : mode === "inventory"
          ? "settled-inventory-binding"
          : "settled-writer-binding",
    );
    expect(f.writer.run).not.toHaveBeenCalled();
    expect(f.writer.recover).not.toHaveBeenCalled();
  },
);

test("the selection file reaches the published diagnosis, the handoff and the real writer manifest before expiry", async () => {
  const clock = new Date();
  clock.setUTCHours(14, 59, 0, 0);
  let now = clock.getTime();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const f = fixture(true, true, true),
    repository = f.options.repository;
  const git = (args: string[]) =>
    execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim();
  git(["remote", "add", "origin", "https://github.com/matchwire/matchwire.git"]);
  const admission = admitCollected(f.get, f.download, f.inventory.evidence[0]!, f.directory);
  const diagnosis = newDiagnosis(
    admission,
    `${admission.occurrence}-${admission.evidence.digest.slice(7, 23)}.json`,
    false,
  );
  diagnosis.mainSha = diagnosis.resolvedMainSha = f.sha;
  diagnosis.attempts = (["source", "main"] as const).map((revision) => ({
    revision,
    result: {
      sha: f.sha,
      status: "expected_refusal",
      completedChecks: 1,
      violations: [],
      usage: { kind: "unknown" },
    },
  }));
  const start = reserveDiagnosis(f.inventory, [], true, now)!;
  const checkpoint = {
    version: 1,
    kind: "diagnosis",
    starts: [start],
    selected: f.inventory,
    result: {
      start: start.identity,
      inventory: f.inventory,
      diagnosis: finishDiagnosis(diagnosis),
      finding: null,
      status: "reused",
      usage: "unknown",
    },
    pending: ["writer"],
  };
  const publish = (
    id: number,
    runId: number,
    jobId: number,
    payload?: unknown,
    emitted?: Buffer,
  ) => {
    const source = { ...f.inventory.source, runId, jobId };
    const bytes =
      emitted ??
      Buffer.from(JSON.stringify({ version: 1, kind: "quality-checkpoint", source, payload }));
    const receipt: ArtifactReceipt = {
      id,
      source,
      kind: "quality-checkpoint",
      digest: hash(bytes),
    };
    f.bytes.set(id, bytes);
    f.all.push(receipt);
    return receipt;
  };
  // What the job's own selection step left on the runner.
  const selectionFile = join(repository, "selection.json");
  writeFileSync(selectionFile, JSON.stringify(checkpoint));
  const childProcess =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const gitCalls: string[][] = [];
  vi.doMock("node:child_process", () => ({
    ...childProcess,
    execFileSync: (command: string, args: string[], options: unknown) =>
      command === "gh"
        ? JSON.stringify(f.get(args.at(-1)!))
        : childProcess.execFileSync(command, args, options as never),
    spawn: (command: string, args: string[], options: unknown) => {
      if (command === "git") {
        gitCalls.push(args);
        if (args[2] === "fetch") args = args.map((arg) => (arg === "origin" ? repository : arg));
      }
      return childProcess.spawn(command, args, options as never);
    },
  }));
  vi.doMock("node:os", async () => ({
    ...(await vi.importActual("node:os")),
    tmpdir: () => repository,
  }));
  vi.doMock("@matchwire/evals/quality-artifacts", async () => ({
    ...(await vi.importActual("@matchwire/evals/quality-artifacts")),
    ghDownload: f.download,
  }));
  vi.doMock("./testing/quality-collection-transport", async () => {
    const { collectionTransport } = await vi.importActual<
      typeof import("./testing/quality-collection-transport")
    >("./testing/quality-collection-transport");
    return {
      collectionTransport: () =>
        collectionTransport(Date.now, (url) => {
          const endpoint = new URL(url).pathname.slice(1) + new URL(url).search;
          if (endpoint.endsWith("/zip")) return { status: 200, body: f.download(endpoint) };
          return { status: 200, body: Buffer.from(JSON.stringify(f.get(endpoint))) };
        }),
    };
  });
  const nativeCall = vi.fn(async () => {
    throw Error("unexpected native mutation/read");
  });
  vi.doMock("@matchwire/evals/quality-github-transport", async () => ({
    ...(await vi.importActual("@matchwire/evals/quality-github-transport")),
    connectGitHub: () => ({ json: nativeCall, upload: nativeCall, download: nativeCall }),
  }));
  const destination = { ...config, repository: f.inventory.source.repo };
  const configFile = join(repository, "github.json");
  writeFileSync(configFile, JSON.stringify(destination));
  const previousArgv = process.argv,
    previousExit = process.exitCode;
  const invoke = async (
    entry: "quality-diagnosis-producer" | "quality-write-handoff" | "quality-write-cli",
    args: string[],
    receipt = "",
    run = 9,
  ) => {
    const output = join(repository, `output-${randomUUID()}`);
    for (const [key, value] of Object.entries({
      GITHUB_REF_NAME: "main",
      GITHUB_RUN_ID: String(run),
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SHA: f.sha,
      GITHUB_JOB: "quality-diagnosis",
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: f.inventory.source.repo,
      SOURCE_RECEIPT: receipt,
      SELECTION_FILE: selectionFile,
      RUNNER_TEMP: repository,
      GITHUB_OUTPUT: output,
    }))
      vi.stubEnv(key, value);
    process.argv = ["node", entry, ...args];
    vi.resetModules();
    const actual = await vi.importActual<typeof import("./testing/quality-revisions")>(
      "./testing/quality-revisions",
    );
    replay.mockImplementation((input, options) =>
      actual.diagnoseRevisions(input, { ...options, repository, temporaryParent: repository }),
    );
    if (entry === "quality-diagnosis-producer")
      await import("./testing/quality-diagnosis-producer");
    else if (entry === "quality-write-handoff") await import("./testing/quality-write-handoff");
    else await import("./testing/quality-write-cli");
    const isRed = process.exitCode === 1;
    process.exitCode = previousExit;
    return { text: existsSync(output) ? readFileSync(output, "utf8") : "", isRed };
  };
  const emittedFile = (output: string) =>
    output
      .split("\n")
      .filter((line) => line.startsWith("file="))
      .at(-1)!
      .slice(5);
  try {
    const producer = await invoke("quality-diagnosis-producer", ["run"]);
    const exactBytes = readFileSync(emittedFile(producer.text));
    const produced = JSON.parse(exactBytes.toString()).payload;
    expect(produced.result).toMatchObject({
      status: "reused",
      diagnosis: { classification: "expected_refusal", pending: "none" },
      finding: null,
    });
    expect(produced.starts).toEqual([start]);
    const current = publish(62, 9, 15, undefined, exactBytes);
    const prepare = await invoke("quality-write-handoff", ["prepare"], JSON.stringify(current));
    expect(prepare.text).toContain("ready=true");
    const selected = join(repository, "quality-writer");
    expect(JSON.parse(readFileSync(join(selected, "inventory.json"), "utf8"))).toEqual(f.inventory);
    expect(JSON.parse(readFileSync(join(selected, "diagnoses.json"), "utf8"))).toEqual([current]);
    expect(f.bytes.get(current.id)).toEqual(exactBytes);
    // Run 9 published the diagnosis; a writer job of run 8 reads it as another run's.
    const consume = async (mode: string, run = 9) => {
      const output = await invoke(
        "quality-write-cli",
        [
          "--inventory",
          join(selected, "inventory.json"),
          "--diagnoses",
          join(selected, "diagnoses.json"),
          "--store",
          join(repository, mode),
          "--repo",
          f.inventory.source.repo,
          "--github-config",
          configFile,
        ],
        "",
        run,
      );
      return { output: output.text, bytes: readFileSync(emittedFile(output.text)) };
    };
    const completed = await consume("immediate");
    expect(completed.output).toContain("complete=true");
    const result = JSON.parse(completed.bytes.toString()).payload;
    expect(result.outcomeManifest.outcomes).toEqual([
      expect.objectContaining({
        occurrence: admission.occurrence,
        digest: admission.evidence.digest,
        classification: "expected_refusal",
        owner: null,
      }),
    ]);
    const completeReceipt = publish(63, 9, 16, undefined, completed.bytes);
    expect(
      manifestReceipt(f.get, f.download, completeReceipt, f.inventory, f.directory, now),
    ).toBeDefined();
    const finding = findingSchema.parse({
      version: 1 as const,
      occurrence: diagnosis.occurrence,
      repository: destination.repository,
      originalDigest: diagnosis.original.digest,
      sourceSha: f.sha,
      mainSha: f.sha,
      ...f.options.causes[diagnosis.occurrence]!,
      frequency: { attempts: 1, violations: 1 },
    });
    const operation = githubOperationFor(destination, finding);
    const obligation: GitHubProgress = {
      version: 1,
      backend: "github",
      operation,
      finding,
      scope: destination,
      owner: null,
      observed: null,
      create: "unknown",
      comment: "unknown",
      commentId: null,
      prepare: "unexecuted",
      preparedReference: null,
      publish: "unexecuted",
      originalReference: null,
      originalDigest: finding.originalDigest,
      bytes: f.bytes.get(50)!.length,
      final: false,
      pending: "unknown",
    };
    const obligationStore = join(repository, "obligation");
    mkdirSync(obligationStore);
    saveJson(join(obligationStore, `writer-${operation.slice(7)}.json`), obligation);
    const intentBytes = readFileSync(join(obligationStore, `writer-${operation.slice(7)}.json`));
    const unresolved = await consume("obligation");
    expect(unresolved.output).toContain("complete=false");
    expect(readFileSync(join(obligationStore, `writer-${operation.slice(7)}.json`))).toEqual(
      intentBytes,
    );
    expect(JSON.parse(unresolved.bytes.toString()).payload).not.toHaveProperty("outcomeManifest");
    expect(
      JSON.parse(readFileSync(join(obligationStore, `writer-${operation.slice(7)}.json`), "utf8"))
        .create,
    ).toBe("unknown");
    expect(nativeCall).toHaveBeenCalled();
    nativeCall.mockClear();
    for (const patch of [
      { digest: `sha256:${"0".repeat(64)}` },
      ...Object.entries({
        repo: "other/repo",
        branch: "foreign",
        workflow: "eval.yml",
        runId: 10,
        attempt: 2,
        jobId: 14,
        sha: "0".repeat(40),
      }).map(([key, value]) => ({ source: { ...current.source, [key]: value } })),
    ]) {
      const refused = await invoke(
        "quality-write-handoff",
        ["prepare"],
        JSON.stringify({ ...current, ...patch }),
      );
      expect(refused, JSON.stringify(patch)).toEqual({ text: "", isRed: true });
    }
    const foreign = structuredClone(f.inventory);
    foreign.source.runId = foreign.evidence[0]!.source.runId = 6;
    for (const key of ["occurrence", "inventory", "selected"]) {
      const invalid = JSON.parse(exactBytes.toString());
      if (key === "occurrence") invalid.payload.result.diagnosis.occurrence = randomUUID();
      else if (key === "inventory") invalid.payload.result.inventory = foreign;
      else invalid.payload.selected = foreign;
      const bytes = Buffer.from(JSON.stringify(invalid));
      f.bytes.set(current.id, bytes);
      const refused = await invoke(
        "quality-write-handoff",
        ["prepare"],
        JSON.stringify({ ...current, digest: hash(bytes) }),
      );
      expect(refused, key).toEqual({ text: "", isRed: true });
    }
    expect(readFileSync(join(obligationStore, `writer-${operation.slice(7)}.json`))).toEqual(
      intentBytes,
    );
    f.bytes.set(current.id, exactBytes);
    // The same publication survives equivalent main; delay alone never renews its start.
    now += 1800001;
    writeFileSync(join(repository, "README.md"), "documentation only\n");
    git(["add", "README.md"]);
    git(["-c", "core.hooksPath=/dev/null", "commit", "-m", "documentation"]);
    expect((await consume("equivalent")).output).toContain("complete=true");
    expect((await consume("equivalent-other-run", 8)).output).toContain("complete=true");
    writeFileSync(join(repository, "contract.ts"), "export const persisted=false;\n");
    git(["add", "contract.ts"]);
    git(["-c", "core.hooksPath=/dev/null", "commit", "-m", "execution input"]);
    const movedSha = git(["rev-parse", "HEAD"]);
    expect(movedSha).not.toBe(f.sha);
    // The run that diagnosed settles its diagnosis at the revision it read, though code landed.
    gitCalls.length = 0;
    const sameRun = await consume("same-run");
    expect(sameRun.output).toContain("complete=true");
    expect(JSON.parse(sameRun.bytes.toString()).payload.outcomeManifest.outcomes).toEqual([
      expect.objectContaining({
        occurrence: admission.occurrence,
        classification: "expected_refusal",
        mainSha: f.sha,
        replays: [expect.objectContaining({ sha: f.sha }), expect.objectContaining({ sha: f.sha })],
      }),
    ]);
    expect(
      JSON.parse(
        readFileSync(
          join(repository, "same-run", `diagnosis-${admission.occurrence}-${f.sha}.json`),
          "utf8",
        ),
      ),
    ).toMatchObject({ mainSha: f.sha, resolvedMainSha: movedSha });
    expect(gitCalls.some((args) => args.includes("--is-ancestor"))).toBe(true);
    expect(gitCalls.some((args) => args.includes("diff-tree"))).toBe(false);
    expect(f.bytes.get(current.id)).toEqual(exactBytes);
    // Another run's writer still needs the diagnosis to equal fetched main.
    const stale = await consume("stale", 8);
    expect(stale.output).toContain("complete=false");
    expect(JSON.parse(stale.bytes.toString()).payload).toMatchObject({
      qualityWrite: { result: { state: "pending", pending: [{ reason: "diagnosis-stale" }] } },
    });
    expect(JSON.parse(stale.bytes.toString()).payload).not.toHaveProperty("outcomeManifest");
    expect(produced.starts).toEqual([start]);
    expect(gitCalls.some((args) => args.includes("diff-tree"))).toBe(true);
    expect(gitCalls.some((args) => args.includes("worktree"))).toBe(false);
    expect(nativeCall).not.toHaveBeenCalled();
  } finally {
    process.argv = previousArgv;
    process.exitCode = previousExit;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const name of [
      "./testing/quality-collection-transport",
      "node:child_process",
      "node:os",
      "@matchwire/evals/quality-artifacts",
      "@matchwire/evals/quality-collection",
      "@matchwire/evals/quality-github-transport",
    ])
      vi.doUnmock(name);
    vi.resetModules();
  }
}, 60000);
