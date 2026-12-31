import { STRING_SHORT_MAX_LENGTH, STRING_MEDIUM_MAX_LENGTH } from "@matchwire/schema";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  artifactName,
  artifactSchema,
  sourceSchema,
  hash,
  listArtifacts,
  MAX_ARTIFACT_BYTES,
  retrieveArtifact,
  type ArtifactReceipt,
  type Envelope,
} from "./quality-artifacts";
import { manifestReceipt, outcomeManifest, type Inventory } from "./quality-outcomes";
import { randomUUID } from "node:crypto";
import { collectAndSave } from "./quality-collection";
import { incremental, keyFor } from "./quality-incremental";
import { MEASUREMENTS, type Get } from "./quality-signals";
const now = Date.now();
const directories: string[] = [];
const directory = () => {
  const path = mkdtempSync(join(tmpdir(), "mw-quality-artifact-"));
  directories.push(path);
  return path;
};
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
const source = {
  repo: "test/repo",
  branch: "main",
  workflow: "eval.yml",
  runId: 7,
  attempt: 2,
  jobId: 10,
  sha: "a".repeat(40),
};
const envelope: Envelope = {
  version: 1,
  kind: "quality-evidence",
  source,
  payload: { synthetic: true, input: [null, "sample"] },
};
const run = {
  id: 7,
  run_attempt: 2,
  path: ".github/workflows/eval.yml",
  event: "schedule",
  head_branch: "main",
  head_sha: source.sha,
  status: "completed",
  conclusion: "failure",
  created_at: new Date(now - 60_000).toISOString(),
  updated_at: new Date(now).toISOString(),
};
const job = {
  id: 10,
  run_id: 7,
  run_attempt: 2,
  name: "eval",
  status: "completed",
  conclusion: "failure",
  steps: MEASUREMENTS["eval.yml"]!.map((name, i) => ({
    name,
    number: i + 1,
    status: "completed",
    conclusion: "failure",
  })),
};
function fixture(body = Buffer.from(JSON.stringify(envelope))) {
  const artifact = {
    id: 50,
    name: artifactName(envelope.kind, source),
    size_in_bytes: body.length,
    expired: false,
    expires_at: new Date(now + 7 * 86400_000).toISOString(),
    digest: hash(body),
    workflow_run: {
      id: 7,
      head_sha: source.sha,
      head_branch: "main",
      repository_id: 1,
      head_repository_id: 1,
    },
  };
  const receipt: ArtifactReceipt = {
    id: artifact.id,
    digest: hash(body),
    source,
    kind: envelope.kind,
  };
  const paths: string[] = [];
  const get: Get = (p) => {
    paths.push(p);
    if (p === "repos/test/repo") return { id: 1 };
    if (p.includes("/artifacts?")) return { total_count: 1, artifacts: [artifact] };
    if (p.includes("/jobs?")) return { total_count: 1, jobs: [job] };
    return run;
  };
  return { artifact, receipt, get, paths, download: () => body };
}

test("artifact source identity is independent of receipt property insertion order", () => {
  const f = fixture();
  f.receipt.source = Object.fromEntries(Object.entries(source).reverse()) as typeof source;
  const result = retrieveArtifact(f.get, f.download, f.receipt, directory(), now);
  expect(result.envelope.source).toEqual(source);
});

function acknowledgedFixture() {
  const artifactFixture = fixture();
  const inventory: Inventory = {
    version: 1,
    source: {
      repo: source.repo,
      branch: source.branch,
      workflow: source.workflow,
      runId: source.runId,
      attempt: source.attempt,
      sha: source.sha,
    },
    jobs: [source.jobId],
    evidence: [artifactFixture.receipt],
    trials: [
      {
        occurrence: randomUUID(),
        digest: artifactFixture.receipt.digest,
        artifactId: artifactFixture.receipt.id,
        jobId: source.jobId,
      },
    ],
  };
  const trial = inventory.trials[0]!;
  const manifest = outcomeManifest(inventory, [
    {
      occurrence: trial.occurrence,
      digest: trial.digest,
      classification: "no_violation",
      sourceSha: source.sha,
      mainSha: source.sha,
      replays: [
        { sha: source.sha, status: "passed", completedChecks: 1, violations: 0 },
        { sha: source.sha, status: "passed", completedChecks: 1, violations: 0 },
      ],
      disposition: "All checks passed",
      owner: null,
    },
  ]);
  const checkpointSource = { ...source, runId: 87, workflow: "harness-tests.yml", jobId: 13 };
  const bytes = Buffer.from(
    JSON.stringify({
      version: 1,
      kind: "quality-checkpoint",
      source: checkpointSource,
      payload: { outcomeManifest: manifest },
    }),
  );
  const artifact = {
    ...artifactFixture.artifact,
    id: 60,
    name: artifactName("quality-checkpoint", checkpointSource),
    size_in_bytes: bytes.length,
    digest: hash(bytes),
    workflow_run: { ...artifactFixture.artifact.workflow_run, id: 87 },
  };
  const get: Get = (p) => {
    if (!p.includes("/runs/87/")) return artifactFixture.get(p);
    if (p.includes("/artifacts?")) return { total_count: 1, artifacts: [artifact] };
    if (p.includes("/jobs?")) return { total_count: 1, jobs: [{ ...job, id: 13, run_id: 87 }] };
    return {
      ...run,
      id: 87,
      path: ".github/workflows/harness-tests.yml",
      event: "workflow_dispatch",
    };
  };
  const download = (endpoint = "") =>
    endpoint.includes("/artifacts/60/") ? bytes : artifactFixture.download();
  const manifestRef: ArtifactReceipt = {
    id: 60,
    kind: "quality-checkpoint",
    source: checkpointSource,
    digest: hash(bytes),
  };
  const ack = manifestReceipt(get, download, manifestRef, inventory, directory(), now);
  return { ...artifactFixture, get, download, ack };
}

test("A1: every artifact page is read before ID/name/digest/source validation", () => {
  const artifactFixture = fixture();
  const paths: string[] = [];
  const rows = Array.from({ length: 101 }, (_, i) => ({
    ...artifactFixture.artifact,
    id: i + 50,
    name: i ? `other-${i}` : artifactFixture.artifact.name,
  }));
  const get: Get = (p) => {
    paths.push(p);
    if (!p.includes("/artifacts?")) return artifactFixture.get(p);
    const page = Number(new URL(`https://test.invalid/${p}`).searchParams.get("page"));
    return { total_count: rows.length, artifacts: rows.slice((page - 1) * 100, page * 100) };
  };
  const dest = directory();
  const value = retrieveArtifact(get, artifactFixture.download, artifactFixture.receipt, dest, now);
  expect(value.envelope).toEqual(envelope);
  expect(JSON.parse(readFileSync(value.path, "utf8"))).toEqual(envelope);
  expect(paths.some((p) => p.endsWith("page=2"))).toBe(true);
  expect(readdirSync(dest)).toEqual(["50.json"]);
});

test("C6: confirmed absence and expiry have distinct reasons from identity mismatch", () => {
  const f = fixture();
  for (const [artifacts, reason] of [
    [[], "artifact-not-found"],
    [[{ ...f.artifact, expired: true }], "artifact-expired"],
    [[{ ...f.artifact, expires_at: new Date(now - 1).toISOString() }], "artifact-expired"],
    [
      [{ ...f.artifact, expired: true, digest: hash(Buffer.from("foreign")) }],
      "artifact-missing-or-mismatch",
    ],
  ] as const) {
    expect(() =>
      retrieveArtifact(
        (p) =>
          p.includes("/artifacts?") ? { total_count: artifacts.length, artifacts } : f.get(p),
        f.download,
        f.receipt,
        directory(),
        now,
      ),
    ).toThrow(new Error(reason));
  }
});

test("A1/A4: a missing digest, duplicate, foreign run/attempt/SHA/job and incomplete pages refuse evidence", () => {
  const artifactFixture = fixture();
  for (const patch of [
    { id: 51 },
    { name: artifactName(envelope.kind, { ...source, attempt: 1 }) },
    { workflow_run: { ...artifactFixture.artifact.workflow_run, id: 8 } },
    { workflow_run: { ...artifactFixture.artifact.workflow_run, head_sha: "b".repeat(40) } },
    { workflow_run: { ...artifactFixture.artifact.workflow_run, head_repository_id: 9 } },
    { digest: null },
  ]) {
    expect(() =>
      retrieveArtifact(
        (p) =>
          p.includes("/artifacts?")
            ? { total_count: 1, artifacts: [{ ...artifactFixture.artifact, ...patch }] }
            : artifactFixture.get(p),
        artifactFixture.download,
        artifactFixture.receipt,
        directory(),
        now,
      ),
    ).toThrow();
  }
  for (const artifacts of [
    [artifactFixture.artifact, { ...artifactFixture.artifact, id: 51 }],
    [artifactFixture.artifact, artifactFixture.artifact],
  ]) {
    expect(() =>
      retrieveArtifact(
        (p) =>
          p.includes("/artifacts?")
            ? { total_count: artifacts.length, artifacts }
            : artifactFixture.get(p),
        artifactFixture.download,
        artifactFixture.receipt,
        directory(),
        now,
      ),
    ).toThrow();
  }
  expect(() => listArtifacts(() => ({ total_count: 2, artifacts: [] }), source.repo, 7)).toThrow();
  expect(() =>
    retrieveArtifact(
      (p) =>
        p.includes("/jobs?")
          ? { total_count: 1, jobs: [{ ...job, run_attempt: 1 }] }
          : artifactFixture.get(p),
      artifactFixture.download,
      artifactFixture.receipt,
      directory(),
      now,
    ),
  ).toThrow();
  for (const change of [{ runId: 8 }, { attempt: 1 }, { sha: "b".repeat(40) }, { jobId: 11 }]) {
    expect(() =>
      retrieveArtifact(
        artifactFixture.get,
        artifactFixture.download,
        { ...artifactFixture.receipt, source: { ...source, ...change } },
        directory(),
        now,
      ),
    ).toThrow();
  }
});
test("A4: interrupted download has no finished output and the same ID can be recovered", () => {
  const artifactFixture = fixture();
  const dest = directory();
  expect(() =>
    retrieveArtifact(
      artifactFixture.get,
      () => {
        throw new Error("interrupted");
      },
      artifactFixture.receipt,
      dest,
      now,
    ),
  ).toThrow();
  expect(readdirSync(dest)).toEqual([]);
  expect(
    retrieveArtifact(
      artifactFixture.get,
      artifactFixture.download,
      artifactFixture.receipt,
      dest,
      now,
    ).artifact.id,
  ).toBe(50);
});
test("A1/A4: digest, byte limit, ZIP and extra path/manifest shape fail before promotion", () => {
  for (const body of [
    Buffer.from("PK\u0003\u0004../../escape"),
    Buffer.from(JSON.stringify({ ...envelope, path: "../../escape" })),
    Buffer.from(JSON.stringify({ ...envelope, source: { ...source, attempt: 1 } })),
    Buffer.alloc(MAX_ARTIFACT_BYTES + 1),
  ]) {
    const artifactFixture = fixture(body);
    const dest = directory();
    expect(() =>
      retrieveArtifact(
        artifactFixture.get,
        artifactFixture.download,
        artifactFixture.receipt,
        dest,
        now,
      ),
    ).toThrow();
    expect(readdirSync(dest)).toEqual([]);
  }
  const artifactFixture = fixture();
  expect(() =>
    retrieveArtifact(
      artifactFixture.get,
      () => Buffer.from("{}"),
      artifactFixture.receipt,
      directory(),
      now,
    ),
  ).toThrow();
});
test("A4/A6: missing artifact keeps the same problem key pending despite writer acknowledgement", () => {
  const artifactFixture = fixture();
  const get: Get = (p) => {
    if (p.includes("/workflows/"))
      return { total_count: 1, workflow_runs: [{ ...run, run_attempt: 1 }] };
    if (p.includes("/artifacts?")) return artifactFixture.get(p);
    if (p.includes("/jobs?")) return { total_count: 1, jobs: [{ ...job, run_attempt: 1 }] };
    return { ...run, run_attempt: 1 };
  };
  const options = { repo: source.repo, branch: "main", now };
  const initial = incremental(get, { ...options, evidence: () => [] });
  const key = initial.summary.eligible[0]!;
  expect(initial.checkpoint.entries[key]?.pending).toContain("artifact");
  const receipt = { key, processed: "issue:1", durableEvidence: "case:1" };
  const failed = incremental(get, {
    ...options,
    checkpoint: initial.checkpoint,
    receipts: [receipt],
    evidence: () => {
      throw new Error("private download error");
    },
  });
  expect(failed.summary.eligible).toEqual([key]);
  expect(JSON.stringify(failed)).not.toContain("private download error");
  const restored = incremental(get, {
    ...options,
    checkpoint: failed.checkpoint,
    receipts: [receipt],
    evidence: () => [
      {
        id: 50,
        digest: artifactFixture.receipt.digest,
        expiresAt: artifactFixture.artifact.expires_at,
      },
    ],
  });
  expect(restored.summary.eligible).toEqual([]);
  expect(restored.checkpoint.entries[key]?.pending).toEqual([]);
});

test("artifact source and API metadata reject oversized boundary strings", () => {
  expect(
    sourceSchema.safeParse({ ...source, repo: `${"r".repeat(STRING_SHORT_MAX_LENGTH)}/r` }).success,
  ).toBe(false);
  expect(
    sourceSchema.safeParse({ ...source, workflow: `${"w".repeat(STRING_SHORT_MAX_LENGTH)}.yml` })
      .success,
  ).toBe(false);
  const oversizedLength = STRING_MEDIUM_MAX_LENGTH + 1;
  expect(sourceSchema.safeParse({ ...source, branch: "b".repeat(oversizedLength) }).success).toBe(
    false,
  );
  expect(artifactSchema.shape.name.safeParse("n".repeat(oversizedLength)).success).toBe(false);
  expect(
    artifactSchema.shape.workflow_run.shape.head_branch.safeParse("b".repeat(oversizedLength))
      .success,
  ).toBe(false);
});
test("capacity: a full store refuses new downloads and keeps acknowledged and foreign files intact", () => {
  const artifactFixture = fixture();
  const dest = directory();
  retrieveArtifact(
    artifactFixture.get,
    artifactFixture.download,
    artifactFixture.receipt,
    dest,
    now,
  );
  let callCount = 0;
  expect(() =>
    retrieveArtifact(
      artifactFixture.get,
      () => {
        callCount++;
        return artifactFixture.download();
      },
      artifactFixture.receipt,
      dest,
      now,
      { maxStoreBytes: artifactFixture.artifact.size_in_bytes - 1 },
    ),
  ).toThrow("storage-capacity-exceeded");
  expect(callCount).toBe(0);
  expect(readFileSync(join(dest, "50.json"))).toEqual(artifactFixture.download());
  writeFileSync(join(dest, "other.json"), "unconfirmed");
  expect(() =>
    retrieveArtifact(
      artifactFixture.get,
      artifactFixture.download,
      artifactFixture.receipt,
      dest,
      now,
      {
        maxStoreBytes: artifactFixture.artifact.size_in_bytes,
      },
    ),
  ).toThrow("storage-capacity-exceeded");
  expect(readFileSync(join(dest, "other.json"), "utf8")).toBe("unconfirmed");
  writeFileSync(join(dest, "50.json"), "foreign replacement");
  expect(() =>
    retrieveArtifact(
      artifactFixture.get,
      artifactFixture.download,
      artifactFixture.receipt,
      dest,
      now,
    ),
  ).toThrow("foreign-copy");
  expect(readFileSync(join(dest, "50.json"), "utf8")).toBe("foreign replacement");
});

test("acknowledged originals may expire without becoming pending when their receipts are rediscovered", () => {
  const manifestFixture = acknowledgedFixture(),
    dest = directory();
  const options = {
    repo: source.repo,
    branch: "main",
    runId: 7,
    now,
    output: join(dest, "summary.json"),
    directory: dest,
    evidence: [manifestFixture.receipt],
  };
  const initial = collectAndSave(manifestFixture.get, manifestFixture.download, options);
  const acknowledged = collectAndSave(manifestFixture.get, manifestFixture.download, {
    ...options,
    checkpoint: initial.output.checkpoint,
    receipts: [manifestFixture.ack],
  });
  const key = keyFor(source.repo, source.workflow, source.runId, source.attempt);
  expect(acknowledged.output.checkpoint.entries[key]?.pending).toEqual([]);
  manifestFixture.artifact.expired = true;
  const recovered = collectAndSave(manifestFixture.get, manifestFixture.download, {
    ...options,
    checkpoint: acknowledged.output.checkpoint,
  });
  expect(recovered.output.checkpoint.entries[key]?.pending).toEqual([]);
});
test("capacity: durable acknowledgement retires only verified owned copies and preserves references on refusal", () => {
  const manifestFixture = acknowledgedFixture();
  const dest = directory();
  const output = join(directory(), "summary.json");
  const firstGet: Get = (p) =>
    p.includes("/workflows/") ? { total_count: 1, workflow_runs: [run] } : manifestFixture.get(p);
  // Direct attempt2 also enumerates attempt1; only this source has a trusted receipt.
  const initial = collectAndSave(firstGet, manifestFixture.download, {
    repo: source.repo,
    branch: "main",
    runId: 7,
    now,
    output,
    directory: dest,
    evidence: [manifestFixture.receipt],
  });
  const key = keyFor(source.repo, source.workflow, source.runId, source.attempt);
  expect(initial.output.checkpoint.entries[key]?.evidence).toHaveLength(1);
  expect(existsSync(join(dest, "50.json"))).toBe(true);
  const receipt = manifestFixture.ack;
  writeFileSync(join(dest, "unrelated"), "other owner");
  const restored = collectAndSave(firstGet, manifestFixture.download, {
    repo: source.repo,
    branch: "main",
    runId: 7,
    now,
    output,
    directory: dest,
    checkpoint: initial.output.checkpoint,
    evidence: [manifestFixture.receipt],
    receipts: [receipt],
  });
  expect(restored.output.checkpoint.entries[key]?.receipt).toEqual(receipt);
  expect(existsSync(join(dest, "50.json"))).toBe(false);
  expect(readFileSync(join(dest, "unrelated"), "utf8")).toBe("other owner");
  // A previous confirmed reference must not allow deleting a later foreign file.
  writeFileSync(join(dest, "50.json"), "other owner");
  const refused = collectAndSave(firstGet, manifestFixture.download, {
    repo: source.repo,
    branch: "main",
    runId: 7,
    now,
    output,
    directory: dest,
    checkpoint: restored.output.checkpoint,
  });
  expect(refused.code).toBe(1);
  expect(refused.output.summary.missing.some((m) => m.reason === "retirement-incomplete")).toBe(
    true,
  );
  expect(refused.output.checkpoint.entries[key]?.evidence).toHaveLength(1);
  expect(readFileSync(join(dest, "50.json"), "utf8")).toBe("other owner");
});

// A checkpoint that an earlier isolated recovery round saved can still be handed in; it is
// never taken as production state, restored or not.
test.each([false, true])(
  "A5: a checkpoint saved by an isolated round is never reused as production (isolated: %s)",
  (isolated) => {
    const destination = directory();
    const empty: Get = () => ({ total_count: 0, workflow_runs: [] });
    const saved = incremental(empty, { repo: source.repo, branch: "main", now }).checkpoint;
    const checkpoint = isolated
      ? {
          ...saved,
          isolation: { workflow: "harness-tests.yml" as const, runId: 7, sha: run.head_sha },
        }
      : saved;
    expect(
      incremental(empty, { repo: source.repo, branch: "main", now, checkpoint }).summary
        .reconcileKeys,
    ).toBe(isolated);
    const origin = { ...source, workflow: "harness-tests.yml" };
    const body = Buffer.from(
      JSON.stringify({
        version: 1,
        kind: "quality-checkpoint",
        source: origin,
        payload: { checkpoint },
      }),
    );
    const artifactFixture = fixture(body);
    const receipt: ArtifactReceipt = {
      ...artifactFixture.receipt,
      source: origin,
      kind: "quality-checkpoint",
    };
    const artifact = { ...artifactFixture.artifact, name: artifactName(receipt.kind, origin) };
    const get: Get = (p) => {
      if (p.includes("/artifacts?")) return { total_count: 1, artifacts: [artifact] };
      if (p.includes("/workflows/")) return { total_count: 0, workflow_runs: [] };
      if (p.includes("/runs/7") && !p.includes("/jobs?"))
        return { ...run, path: ".github/workflows/harness-tests.yml" };
      return artifactFixture.get(p);
    };
    const result = collectAndSave(get, artifactFixture.download, {
      repo: source.repo,
      branch: "main",
      now,
      output: join(destination, "summary.json"),
      directory: join(destination, "evidence"),
      restore: receipt,
    });
    expect(result.output.restoration).toBe(isolated ? "unavailable" : "restored");
  },
);

test("capacity: restored checkpoint downloads are temporary and an oversized restore preserves the old output", () => {
  const destination = directory();
  const output = join(destination, "summary.json");
  const checkpoint = incremental(() => ({ total_count: 0, workflow_runs: [] }), {
    repo: source.repo,
    branch: "main",
    now,
  }).checkpoint;
  const origin = { ...source, workflow: "harness-tests.yml" };
  const body = Buffer.from(
    JSON.stringify({
      version: 1,
      kind: "quality-checkpoint",
      source: origin,
      payload: { checkpoint },
    }),
  );
  const artifactFixture = fixture(body);
  const receipt: ArtifactReceipt = {
    ...artifactFixture.receipt,
    source: origin,
    kind: "quality-checkpoint",
  };
  const artifact = { ...artifactFixture.artifact, name: artifactName(receipt.kind, origin) };
  const get: Get = (p) => {
    if (p.includes("/artifacts?")) return { total_count: 1, artifacts: [artifact] };
    if (p.includes("/workflows/")) return { total_count: 0, workflow_runs: [] };
    if (p.includes("/runs/7") && !p.includes("/jobs?"))
      return { ...run, path: ".github/workflows/harness-tests.yml" };
    return artifactFixture.get(p);
  };
  const options = {
    repo: source.repo,
    branch: "main",
    now,
    output,
    directory: join(destination, "evidence"),
    restore: receipt,
  };
  expect(collectAndSave(get, artifactFixture.download, options).output.restoration).toBe(
    "restored",
  );
  expect(readdirSync(destination)).toEqual(["evidence", "summary.json"]);
  expect(readdirSync(join(destination, "evidence"))).toEqual([]);
  const previous = readFileSync(output);
  expect(() =>
    collectAndSave(get, artifactFixture.download, {
      ...options,
      limits: { maxDocumentBytes: body.length - 1 },
    }),
  ).toThrow("storage-capacity-exceeded");
  expect(readFileSync(output)).toEqual(previous);
  expect(readdirSync(destination)).toEqual(["evidence", "summary.json"]);
  expect(readdirSync(join(destination, "evidence"))).toEqual([]);
});

test("capacity: terminating a downloader process does not block recovery by another process", () => {
  const artifactFixture = fixture();
  const dest = directory();
  const module = new URL("./quality-artifacts.ts", import.meta.url).href;
  const child = (interrupt: boolean) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
    import { retrieveArtifact } from ${JSON.stringify(module)};
    const run = ${JSON.stringify(run)}, job = ${JSON.stringify(job)}, artifact = ${JSON.stringify(artifactFixture.artifact)};
    const get = p => p === 'repos/test/repo' ? {id: 1} : p.includes('/artifacts?') ? {total_count: 1, artifacts: [artifact]} : p.includes('/jobs?') ? {total_count: 1, jobs: [job]} : run;
    retrieveArtifact(get, () => { ${interrupt ? "process.kill(process.pid, 'SIGKILL');" : ""} return Buffer.from(${JSON.stringify(artifactFixture.download().toString("base64"))}, 'base64'); }, ${JSON.stringify(artifactFixture.receipt)}, ${JSON.stringify(dest)}, ${now});
  `,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
  const killed = child(true);
  expect(killed.signal).toBe("SIGKILL");
  expect(existsSync(join(dest, "50.json"))).toBe(false);
  const recovered = child(false);
  expect(recovered.status, recovered.stderr).toBe(0);
  expect(readFileSync(join(dest, "50.json"))).toEqual(artifactFixture.download());
  expect(readdirSync(dest)).not.toContain(".artifact-lock");
});

test("capacity: changing a signal or losing its snapshot cannot orphan unconfirmed evidence", () => {
  const artifactFixture = fixture();
  const evidence = [
    {
      id: 50,
      digest: artifactFixture.receipt.digest,
      expiresAt: artifactFixture.artifact.expires_at,
    },
  ];
  const key = keyFor(source.repo, source.workflow, 7, 2);
  const options = { repo: source.repo, branch: "main", runId: 7, now };
  const initial = incremental(
    (p) =>
      p.includes("/jobs?")
        ? artifactFixture.get(p)
        : { ...run, status: "in_progress", conclusion: null },
    { ...options, evidence: () => evidence },
  );
  const changed = incremental(artifactFixture.get, {
    ...options,
    checkpoint: initial.checkpoint,
    evidence: () => [],
  });
  expect(changed.checkpoint.entries[key]?.pending).toContain("artifact");
  expect(changed.checkpoint.entries[key]?.evidence).toEqual(evidence);
  const missing = incremental(
    (p) => {
      if (p.includes("/attempts/")) throw new Error("outage");
      return artifactFixture.get(p);
    },
    { ...options, checkpoint: initial.checkpoint, evidence: () => [] },
  );
  expect(missing.checkpoint.entries[key]?.pending).toContain("snapshot");
  expect(missing.checkpoint.entries[key]?.evidence).toEqual(evidence);
});

test("capacity: acknowledgement must be persisted before deleting any local evidence", () => {
  const manifestFixture = acknowledgedFixture(),
    dest = directory(),
    output = join(directory(), "summary.json");
  const options = {
    repo: source.repo,
    branch: "main",
    runId: 7,
    now,
    output,
    directory: dest,
    evidence: [manifestFixture.receipt],
  };
  const initial = collectAndSave(manifestFixture.get, manifestFixture.download, options);
  const previous = readFileSync(output);
  expect(() =>
    collectAndSave(manifestFixture.get, manifestFixture.download, {
      ...options,
      checkpoint: initial.output.checkpoint,
      receipts: [manifestFixture.ack],
      limits: { maxDocumentBytes: previous.length + 10 },
    }),
  ).toThrow("storage-capacity-exceeded");
  expect(readFileSync(output)).toEqual(previous);
  expect(readFileSync(join(dest, "50.json"))).toEqual(manifestFixture.download());
});

test("capacity: new trusted receipt is validated and merged without losing an older unconfirmed copy", () => {
  const artifactFixture = fixture(),
    dest = directory(),
    output = join(directory(), "summary.json");
  const options = {
    repo: source.repo,
    branch: "main",
    runId: 7,
    now,
    output,
    directory: dest,
    evidence: [artifactFixture.receipt],
  };
  const initial = collectAndSave(artifactFixture.get, artifactFixture.download, options);
  const nextSource = { ...source, jobId: 11 };
  const body = Buffer.from(JSON.stringify({ ...envelope, source: nextSource }));
  const next = {
    ...artifactFixture.artifact,
    id: 51,
    name: artifactName("quality-evidence", nextSource),
    size_in_bytes: body.length,
    digest: hash(body),
  };
  const receipt = { ...artifactFixture.receipt, id: 51, source: nextSource, digest: hash(body) };
  let listed = 0;
  const get: Get = (p) => {
    if (p.includes("/artifacts?")) {
      listed++;
      return { total_count: 2, artifacts: [artifactFixture.artifact, next] };
    }
    if (p.includes("/jobs?")) return { total_count: 2, jobs: [job, { ...job, id: 11 }] };
    return artifactFixture.get(p);
  };
  const merged = collectAndSave(get, () => body, {
    ...options,
    checkpoint: initial.output.checkpoint,
    evidence: [receipt],
  });
  const key = keyFor(source.repo, source.workflow, 7, 2);
  expect(listed).toBeGreaterThan(0);
  expect(merged.output.checkpoint.entries[key]?.evidence?.map((e) => e.id)).toEqual([50, 51]);
  expect(merged.output.summary.changed).toContain(key);
  expect(readFileSync(join(dest, "50.json"))).toEqual(artifactFixture.download());
  expect(readFileSync(join(dest, "51.json"))).toEqual(body);
});

test("capacity: a copy shared with an unconfirmed entry is retained after another entry is confirmed", () => {
  const manifestFixture = acknowledgedFixture(),
    dest = directory(),
    output = join(directory(), "summary.json");
  const options = {
    repo: source.repo,
    branch: "main",
    runId: 7,
    now,
    output,
    directory: dest,
    evidence: [manifestFixture.receipt],
  };
  const initial = collectAndSave(manifestFixture.get, manifestFixture.download, options);
  const key = keyFor(source.repo, source.workflow, 7, 2);
  const entry = initial.output.checkpoint.entries[key]!;
  const sharedKey = keyFor(source.repo, source.workflow, 8, 2);
  const checkpoint = structuredClone(initial.output.checkpoint);
  checkpoint.entries[sharedKey] = {
    ...entry,
    runId: 8,
    pending: ["artifact"],
    signal: {
      ...entry.signal!,
      key: sharedKey,
      run: { ...run, id: 8, status: "completed", conclusion: "failure" },
    },
  };
  const result = collectAndSave(manifestFixture.get, manifestFixture.download, {
    ...options,
    checkpoint,
    receipts: [manifestFixture.ack],
  });
  expect(result.code).toBe(1);
  expect(result.output.summary.missing.some((m) => m.reason === "retirement-incomplete")).toBe(
    true,
  );
  expect(result.output.checkpoint.entries[key]?.evidence).toHaveLength(1);
  expect(result.output.checkpoint.entries[sharedKey]?.evidence).toHaveLength(1);
  expect(readFileSync(join(dest, "50.json"))).toEqual(manifestFixture.download());
});

test("C5/C7: retired publication keeps confirmation through repeated JSON restoration", () => {
  const f = acknowledgedFixture(),
    dest = directory(),
    output = join(directory(), "summary.json");
  const options = { repo: source.repo, branch: "main", now, output, directory: dest };
  const initial = collectAndSave(f.get, f.download, {
    ...options,
    runId: 7,
    evidence: [f.receipt],
  });
  const key = keyFor(source.repo, source.workflow, source.runId, source.attempt);
  const entry = initial.output.checkpoint.entries[key]!;
  const oldRun = { ...run, created_at: new Date(now - 31 * 86400_000).toISOString() };
  entry.signal!.run = { ...entry.signal!.run!, created_at: oldRun.created_at };
  entry.pending = [];
  entry.receipt = f.ack;
  entry.publications = [{ jobId: source.jobId, receipt: f.receipt }];
  const original = structuredClone(entry);
  initial.output.checkpoint.entries = { [key]: entry };
  f.artifact.expired = true;
  const get: Get = (path) =>
    path.includes("/workflows/")
      ? { total_count: 0, workflow_runs: [] }
      : path.includes("/runs/7") && !path.includes("/jobs?") && !path.includes("/artifacts?")
        ? oldRun
        : f.get(path);
  let checkpoint = initial.output.checkpoint;
  for (let round = 0; round < 3; round++) {
    const result = collectAndSave(get, f.download, {
      ...options,
      directory: round === 2 ? directory() : dest,
      checkpoint,
      receipts: [f.ack],
      evidence: [f.receipt],
    });
    checkpoint = JSON.parse(readFileSync(output, "utf8")).checkpoint;
    expect(result.code).toBe(0);
    expect(checkpoint.entries[key]!.pending).toEqual([]);
    expect(checkpoint.entries[key]!.receipt).toEqual(original.receipt);
    expect(checkpoint.entries[key]!.evidence).toEqual(original.evidence);
    expect(checkpoint.entries[key]!.publications).toEqual(original.publications);
    expect(result.output.summary.eligible).toEqual([]);
    expect(existsSync(join(dest, "50.json"))).toBe(false);
  }
});
