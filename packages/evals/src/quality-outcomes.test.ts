import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
import { artifactName, hash, type Envelope, type ArtifactReceipt } from "./quality-artifacts";
import { collectAndSave } from "./quality-collection";
import {
  inventoryMatches,
  manifestReceipt,
  outcomeManifest,
  type Inventory,
  type Outcome,
} from "./quality-outcomes";
import { keyFor } from "./quality-incremental";
import { boundedBytes, reserveStore } from "./quality-storage";
import { cli } from "./quality-signals";
import { githubOperationFor } from "./quality-github-writer";
import { config } from "./quality-github-scope-fixture";
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const root = () => {
  const r = mkdtempSync(join(tmpdir(), "quality-outcomes-"));
  roots.push(r);
  return r;
};
test.each([
  "native",
  "mixed-intent",
  "substituted-intent",
  "other-destination",
  "another-backend",
  "repository",
  "repository-id",
  "release",
  "selection",
  "unqualified-owner",
  "operation",
])("GitHub manifest binds every owner and original: %s", (mode) => {
  const f = fixture();
  const outcomes = structuredClone(f.outcomes);
  const owner = outcomes[1]!.owner!;
  if (mode === "mixed-intent" || mode === "substituted-intent") {
    owner.scope.todo = { id: 34, name: "todo" };
    if (mode === "mixed-intent")
      owner.operation = githubOperationFor(owner.scope, {
        occurrence: outcomes[1]!.occurrence,
        originalDigest: outcomes[1]!.digest,
      });
  }
  if (mode === "other-destination") owner.scope.releaseId++;
  if (mode === "another-backend") Object.assign(owner, { backend: "another" });
  if (mode === "repository") owner.scope.repository = "other/repo";
  if (mode === "repository-id") owner.issueId = "github:12:101:1";
  if (mode === "release") owner.originalReference = "github-asset:11:23:301";
  if (mode === "selection") owner.scope.selection = { kind: "issue", id: 102, number: 1 };
  if (mode === "unqualified-owner") owner.issueId = "issue-101";
  if (mode === "operation") owner.operation = hash(Buffer.from("old"));
  if (mode !== "native" && mode !== "mixed-intent") {
    expect(() => outcomeManifest(f.inventory, outcomes)).toThrow();
    return;
  }
  const manifest = outcomeManifest(f.inventory, outcomes);
  f.bytes.set(
    60,
    Buffer.from(
      JSON.stringify({
        version: 1,
        kind: "quality-checkpoint",
        source: f.receipt.source,
        payload: { outcomeManifest: manifest },
      }),
    ),
  );
  const receipt = { ...f.receipt, digest: hash(f.bytes.get(60)!) };
  f.all[f.all.length - 1] = receipt;
  expect(manifestReceipt(f.get, f.download, receipt, f.inventory, f.directory)).toHaveProperty(
    "manifest.inventory",
    f.inventory,
  );
});
function fixture(
  disposition = "Confirmed persisted value differs on both revisions",
  publisherSha = "a".repeat(40),
) {
  const now = Date.now(),
    directory = root(),
    source = {
      repo: "test/repo",
      branch: "main",
      workflow: "eval.yml",
      runId: 7,
      attempt: 1,
      sha: "a".repeat(40),
    };
  const originals: Envelope[] = [11, 12].map((jobId) => ({
    version: 1,
    kind: "quality-evidence",
    source: { ...source, jobId },
    payload: { synthetic: true, wholeOriginal: `job ${jobId}` },
  }));
  const bytes = new Map(originals.map((e, n) => [50 + n, Buffer.from(JSON.stringify(e))]));
  const evidence: ArtifactReceipt[] = originals.map((envelope, n) => ({
    id: 50 + n,
    digest: hash(bytes.get(50 + n)!),
    kind: envelope.kind,
    source: envelope.source,
  }));
  const inventory: Inventory = {
    version: 1,
    source,
    jobs: [11, 12],
    evidence,
    trials: evidence.map((evidenceReceipt) => ({
      occurrence: randomUUID(),
      digest: evidenceReceipt.digest,
      artifactId: evidenceReceipt.id,
      jobId: evidenceReceipt.source.jobId,
    })),
  };
  const outcomes: Outcome[] = inventory.trials.map((trial, n) => ({
    occurrence: trial.occurrence,
    digest: trial.digest,
    classification: "bug",
    sourceSha: source.sha,
    mainSha: "b".repeat(40),
    replays: [
      { sha: source.sha, completedChecks: 1, violations: 1, status: "violation" },
      { sha: "b".repeat(40), completedChecks: 1, violations: 1, status: "violation" },
    ],
    disposition,
    owner: {
      backend: "github",
      scope: structuredClone(config),
      issueId: `github:11:${101 + n}:${1 + n}`,
      originalReference: `github-asset:11:22:${301 + n}`,
      originalDigest: trial.digest,
      operation: githubOperationFor(config, {
        occurrence: trial.occurrence,
        originalDigest: trial.digest,
      }),
    },
  }));
  const manifestSource = {
    ...source,
    sha: publisherSha,
    workflow: "harness-tests.yml",
    runId: 8,
    jobId: 13,
  };
  const manifest: Envelope = {
    version: 1,
    kind: "quality-checkpoint",
    source: manifestSource,
    payload: { outcomeManifest: outcomeManifest(inventory, outcomes) },
  };
  bytes.set(60, Buffer.from(JSON.stringify(manifest)));
  const receipt: ArtifactReceipt = {
    id: 60,
    digest: hash(bytes.get(60)!),
    source: manifestSource,
    kind: manifest.kind,
  };
  const all = [...evidence, receipt];
  const run = (runId: number) => ({
    id: runId,
    run_attempt: 1,
    path: `.github/workflows/${runId === 7 ? "eval.yml" : "harness-tests.yml"}`,
    event: runId === 7 ? "schedule" : "workflow_dispatch",
    head_branch: "main",
    head_sha: runId === 7 ? source.sha : publisherSha,
    status: "completed",
    conclusion: "failure",
    created_at: new Date(now - 1000).toISOString(),
    updated_at: new Date(now).toISOString(),
  });
  const jobs = (r: number) =>
    (r === 7 ? [11, 12] : [13]).map((id) => ({
      id,
      run_id: r,
      run_attempt: 1,
      name: "eval",
      status: "completed",
      conclusion: "failure",
      steps: [],
    }));
  const get = (endpoint: string): unknown => {
    if (endpoint === "repos/test/repo") return { id: 1, default_branch: "main" };
    if (endpoint.includes("/workflows/")) return { total_count: 1, workflow_runs: [run(7)] };
    const runId = endpoint.includes("/runs/8/") ? 8 : 7;
    if (endpoint.includes("/jobs?")) return { total_count: jobs(runId).length, jobs: jobs(runId) };
    if (endpoint.includes("/artifacts?")) {
      const rows = all
        .filter((a) => a.source.runId === runId)
        .map((artifact) => ({
          id: artifact.id,
          name: artifactName(artifact.kind, artifact.source),
          size_in_bytes: bytes.get(artifact.id)!.length,
          expired: false,
          expires_at: new Date(
            now + (artifact.kind === "quality-evidence" ? 7 : 30) * 86400_000,
          ).toISOString(),
          digest: artifact.digest,
          workflow_run: {
            id: runId,
            head_sha: artifact.source.sha,
            head_branch: "main",
            repository_id: 1,
            head_repository_id: 1,
          },
        }));
      return { total_count: rows.length, artifacts: rows };
    }
    return run(runId);
  };
  const download = (endpoint: string) => bytes.get(Number(endpoint.split("/").at(-2)))!;
  return {
    now,
    directory,
    inventory,
    outcomes,
    receipt,
    evidence,
    get,
    download,
    manifest,
    bytes,
    all,
    key: keyFor("test/repo", "eval.yml", 7, 1),
  };
}
test("AC6: complete multi-owner manifest verifies through artifact retrieval and real collectAndSave before retirement", () => {
  const manifestFixture = fixture(),
    receipt = manifestReceipt(
      manifestFixture.get,
      manifestFixture.download,
      manifestFixture.receipt,
      manifestFixture.inventory,
      manifestFixture.directory,
      manifestFixture.now,
    );
  const options = {
    repo: "test/repo",
    branch: "main",
    directory: manifestFixture.directory,
    output: join(manifestFixture.directory, "checkpoint.json"),
    now: manifestFixture.now,
    evidence: manifestFixture.evidence,
  };
  const first = collectAndSave(manifestFixture.get, manifestFixture.download, options);
  expect(first.output.checkpoint.entries[manifestFixture.key]?.receipt).toBeUndefined();
  const final = collectAndSave(manifestFixture.get, manifestFixture.download, {
    ...options,
    checkpoint: first.output.checkpoint,
    receipts: [receipt],
  });
  expect(final.output.checkpoint.entries[manifestFixture.key]?.receipt).toEqual(receipt);
  expect(final.output.checkpoint.entries[manifestFixture.key]?.pending).toEqual([]);
  expect(readdirSync(manifestFixture.directory)).not.toContain("50.json");
  expect(
    JSON.parse(readFileSync(options.output, "utf8")).checkpoint.entries[manifestFixture.key]
      .receipt,
  ).toEqual(receipt);
});
test("AC6: missing and duplicate trial, pending sibling, changed digest and forged owner cannot make a receipt", () => {
  const manifestFixture = fixture();
  for (const results of [
    manifestFixture.outcomes.slice(1),
    [...manifestFixture.outcomes, manifestFixture.outcomes[0]!],
    [{ ...manifestFixture.outcomes[0], classification: "pending" }, manifestFixture.outcomes[1]],
    [
      { ...manifestFixture.outcomes[0], digest: hash(Buffer.from("changed")) },
      manifestFixture.outcomes[1],
    ],
    [{ ...manifestFixture.outcomes[0], owner: null }, manifestFixture.outcomes[1]],
  ])
    expect(() => outcomeManifest(manifestFixture.inventory, results as Outcome[])).toThrow();
  expect(() =>
    outcomeManifest(
      {
        ...manifestFixture.inventory,
        trials: [manifestFixture.inventory.trials[0]!, manifestFixture.inventory.trials[0]!],
      },
      manifestFixture.outcomes,
    ),
  ).toThrow();
  const entry = collectAndSave(manifestFixture.get, manifestFixture.download, {
    repo: "test/repo",
    branch: "main",
    directory: manifestFixture.directory,
    output: join(manifestFixture.directory, "checkpoint.json"),
    now: manifestFixture.now,
    evidence: manifestFixture.evidence,
  }).output.checkpoint.entries[manifestFixture.key]!;
  expect(inventoryMatches(manifestFixture.inventory, entry, "test/repo")).toBe(true);
  expect(
    inventoryMatches(
      manifestFixture.inventory,
      {
        ...entry,
        evidence: [
          ...entry.evidence!,
          {
            id: 99,
            digest: hash(Buffer.from("new")),
            expiresAt: new Date(manifestFixture.now + 1000).toISOString(),
          },
        ],
      },
      "test/repo",
    ),
  ).toBe(false);
});
test("AC6: nonbug summary contains dispositions and digests, not full originals or fabricated owners", () => {
  const manifestFixture = fixture();
  const outcomes = manifestFixture.outcomes.map(
    (outcome): Outcome => ({
      ...outcome,
      classification: "repaired",
      owner: null,
      replays: [outcome.replays[0]!, { ...outcome.replays[1]!, status: "passed", violations: 0 }],
    }),
  );
  const manifest = outcomeManifest(manifestFixture.inventory, outcomes);
  expect(JSON.stringify(manifest)).not.toContain("wholeOriginal");
  expect(manifest.outcomes.every((o) => !o.owner)).toBe(true);
  expect(() =>
    outcomeManifest(manifestFixture.inventory, [
      { ...outcomes[0]!, original: "extra" },
      outcomes[1]!,
    ] as Outcome[]),
  ).toThrow();
});

test("AC1/6: unexecuted or inconsistent replay checks cannot acknowledge any trial", () => {
  const manifestFixture = fixture();
  for (const change of [{ completedChecks: 0 }, { violations: 2 }, { status: "passed" as const }]) {
    const outcomes = structuredClone(manifestFixture.outcomes);
    Object.assign(outcomes[0]!.replays[1]!, change);
    expect(() => outcomeManifest(manifestFixture.inventory, outcomes)).toThrow();
  }
});

test.each([false, true])(
  "AC6: later evidence invalidates restored receipt with explicit evidence=%s",
  (explicit) => {
    const manifestFixture = fixture(),
      receipt = manifestReceipt(
        manifestFixture.get,
        manifestFixture.download,
        manifestFixture.receipt,
        manifestFixture.inventory,
        manifestFixture.directory,
        manifestFixture.now,
      );
    const options = {
      repo: "test/repo",
      branch: "main",
      directory: manifestFixture.directory,
      output: join(manifestFixture.directory, "checkpoint.json"),
      now: manifestFixture.now,
      evidence: manifestFixture.evidence,
    };
    const confirmed = collectAndSave(manifestFixture.get, manifestFixture.download, {
      ...options,
      receipts: [receipt],
    });
    expect(confirmed.output.checkpoint.entries[manifestFixture.key]?.receipt).toEqual(receipt);
    const changed = (endpoint: string) => {
      const result = manifestFixture.get(endpoint);
      if (!endpoint.includes("/runs/7/artifacts?")) return result;
      const r = result as { total_count: number; artifacts: Record<string, unknown>[] };
      return {
        total_count: r.total_count + 1,
        artifacts: [
          ...r.artifacts,
          { ...r.artifacts[0], id: 99, name: "quality-evidence-7-1-99.json" },
        ],
      };
    };
    const pending = collectAndSave(changed, manifestFixture.download, {
      ...options,
      evidence: explicit ? manifestFixture.evidence : undefined,
      checkpoint: confirmed.output.checkpoint,
    });
    expect(pending.output.checkpoint.entries[manifestFixture.key]?.receipt).toBeUndefined();
    expect(pending.output.checkpoint.entries[manifestFixture.key]?.pending).toContain("artifact");
  },
);

test.each(["document", "store"])(
  "review: manifest retrieval respects the caller's smaller %s limit",
  (kind) => {
    const manifestFixture = fixture();
    expect(() =>
      manifestReceipt(
        manifestFixture.get,
        manifestFixture.download,
        manifestFixture.receipt,
        manifestFixture.inventory,
        manifestFixture.directory,
        manifestFixture.now,
        kind === "document" ? { maxDocumentBytes: 100 } : { maxStoreBytes: 100 },
      ),
    ).toThrow("storage-capacity-exceeded");
    expect(readdirSync(manifestFixture.directory)).toEqual([]);
  },
);

test("review: collector forwards lowered limits when revalidating an explicit manifest receipt", () => {
  const manifestFixture = fixture(),
    receipt = manifestReceipt(
      manifestFixture.get,
      manifestFixture.download,
      manifestFixture.receipt,
      manifestFixture.inventory,
      root(),
      manifestFixture.now,
    );
  expect(() =>
    collectAndSave(manifestFixture.get, manifestFixture.download, {
      repo: "test/repo",
      branch: "main",
      directory: manifestFixture.directory,
      output: join(manifestFixture.directory, "checkpoint.json"),
      now: manifestFixture.now,
      evidence: manifestFixture.evidence,
      receipts: [receipt],
      limits: { maxDocumentBytes: 1000 },
    }),
  ).toThrow("storage-capacity-exceeded");
  expect(readdirSync(manifestFixture.directory)).not.toContain(
    artifactName("quality-checkpoint", manifestFixture.receipt.source),
  );
});

function isStorageCapacityFailure(failure: string) {
  return failure === "document" || failure === "store";
}

test.each([
  "document",
  "store",
  "requests",
  "deadline",
  "metadata",
  "download",
  "short-download",
  "artifacts-missing-page",
  "artifacts-changed-total",
  "artifacts-duplicate",
  "artifacts-shape",
  "jobs-missing-page",
  "jobs-changed-total",
  "jobs-duplicate",
  "jobs-shape",
])("confirmed receipt survives incomplete %s verification with room to persist", (failure) => {
  const manifestFixture = fixture("€".repeat(2048)),
    receipt = manifestReceipt(
      manifestFixture.get,
      manifestFixture.download,
      manifestFixture.receipt,
      manifestFixture.inventory,
      root(),
      manifestFixture.now,
    ),
    options = {
      repo: "test/repo",
      branch: "main",
      directory: manifestFixture.directory,
      output: join(manifestFixture.directory, "checkpoint.json"),
      now: manifestFixture.now,
      evidence: manifestFixture.evidence,
    },
    confirmed = collectAndSave(manifestFixture.get, manifestFixture.download, {
      ...options,
      receipts: [receipt],
    });
  expect(confirmed.output.checkpoint.entries[manifestFixture.key]?.receipt).toEqual(receipt);
  const previous = readFileSync(options.output),
    snapshot = structuredClone(confirmed.output.checkpoint),
    manifestBytes = manifestFixture.download("repos/test/repo/actions/artifacts/60/zip").length,
    unconfirmed = join(manifestFixture.directory, "unconfirmed.json"),
    original = Buffer.from('{"unconfirmed":"retain complete evidence"}');
  writeFileSync(unconfirmed, original);
  rmSync(join(manifestFixture.directory, "60.json"));
  const limits = {
    maxDocumentBytes: failure === "document" ? previous.length + 2048 : 8 * 1024 * 1024,
    maxStoreBytes:
      failure === "store"
        ? previous.length + original.length + manifestBytes - 1
        : 64 * 1024 * 1024,
  };
  if (failure === "document") expect(manifestBytes).toBeGreaterThan(limits.maxDocumentBytes);
  // The failure must occur while retrieving the manifest, not on final summary persistence.
  expect(() => boundedBytes(confirmed.output, limits.maxDocumentBytes)).not.toThrow();
  expect(() =>
    reserveStore(
      manifestFixture.directory,
      options.output,
      previous.length + 1024,
      limits.maxStoreBytes,
    ),
  ).not.toThrow();
  const get = (endpoint: string) => {
    if (failure === "metadata" && endpoint.includes("/runs/8"))
      throw new Error("private upstream response");
    const result = manifestFixture.get(endpoint);
    const key = failure.startsWith("artifacts-") ? "artifacts" : "jobs";
    if (
      !failure.startsWith(`${key}-`) ||
      !endpoint.includes("/runs/8/") ||
      !endpoint.includes(`/${key}?`)
    )
      return result;
    const rows = (result as Record<string, unknown[]>)[key]!;
    const first = new URL(endpoint, "https://api.github.com").searchParams.get("page") === "1";
    if (failure.endsWith("shape")) return { total_count: 2, [key]: null };
    if (failure.endsWith("duplicate")) return { total_count: 2, [key]: [rows[0], rows[0]] };
    return {
      total_count: !first && failure.endsWith("changed-total") ? 3 : 2,
      [key]: first ? rows : [],
    };
  };
  const download = (endpoint: string) => {
    if (failure === "download") throw new Error("private upstream response");
    if (failure === "short-download") return manifestFixture.download(endpoint).subarray(0, -1);
    return manifestFixture.download(endpoint);
  };
  expect(() =>
    collectAndSave(get, download, {
      ...options,
      evidence: undefined,
      checkpoint: confirmed.output.checkpoint,
      limits,
      ...(failure === "requests" ? { maxRequests: 1 } : {}),
      ...(failure === "deadline" ? { deadline: 0 } : {}),
    }),
  ).toThrow(isStorageCapacityFailure(failure) ? "storage-capacity-exceeded" : "collection-");
  expect(readFileSync(options.output)).toEqual(previous);
  expect(readFileSync(unconfirmed)).toEqual(original);
  expect(confirmed.output.checkpoint).toEqual(snapshot);
  if (failure === "metadata") {
    expect(
      cli(
        [
          "--repo",
          "test/repo",
          "--directory",
          manifestFixture.directory,
          "--checkpoint",
          options.output,
          "--output",
          options.output,
        ],
        get,
      ),
    ).toEqual({
      code: 1,
      output: { error: "collection-unavailable", incomplete: true },
    });
    expect(readFileSync(options.output)).toEqual(previous);
  }
});

test.each(["metadata", "complete-download"])(
  "confirmed receipt is invalidated when %s proves a digest mismatch",
  (source) => {
    const manifestFixture = fixture(),
      receipt = manifestReceipt(
        manifestFixture.get,
        manifestFixture.download,
        manifestFixture.receipt,
        manifestFixture.inventory,
        root(),
        manifestFixture.now,
      ),
      options = {
        repo: "test/repo",
        branch: "main",
        directory: manifestFixture.directory,
        output: join(manifestFixture.directory, "checkpoint.json"),
        now: manifestFixture.now,
        evidence: manifestFixture.evidence,
      },
      confirmed = collectAndSave(manifestFixture.get, manifestFixture.download, {
        ...options,
        receipts: [receipt],
      });
    const get = (endpoint: string) => {
      const result = manifestFixture.get(endpoint);
      if (source !== "metadata" || !endpoint.includes("/runs/8/artifacts?")) return result;
      const page = result as { artifacts: Record<string, unknown>[] };
      return {
        ...page,
        artifacts: page.artifacts.map((a) => ({ ...a, digest: `sha256:${"0".repeat(64)}` })),
      };
    };
    const result = collectAndSave(
      get,
      (endpoint) => {
        const bytes = manifestFixture.download(endpoint);
        return source === "complete-download" ? Buffer.alloc(bytes.length, "x") : bytes;
      },
      {
        ...options,
        evidence: undefined,
        checkpoint: confirmed.output.checkpoint,
      },
    );
    expect(result.output.checkpoint.entries[manifestFixture.key]?.receipt).toBeUndefined();
    expect(result.output.checkpoint.entries[manifestFixture.key]?.pending).toContain("writer");
  },
);

test("a repaired publisher authenticates separately from unchanged producer evidence", () => {
  const f = fixture(undefined, "c".repeat(40));
  const result = manifestReceipt(f.get, f.download, f.receipt, f.inventory, f.directory, f.now);
  expect(result.manifest?.inventory).toEqual(f.inventory);
  expect(result.manifest?.inventory.source.sha).toBe("a".repeat(40));
  expect(() =>
    manifestReceipt(
      f.get,
      f.download,
      f.receipt,
      { ...f.inventory, source: { ...f.inventory.source, sha: "c".repeat(40) } },
      f.directory,
      f.now,
    ),
  ).toThrow();
});
