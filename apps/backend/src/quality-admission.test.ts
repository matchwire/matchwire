import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { artifactName, hash } from "@matchwire/evals/quality-artifacts";
import {
  admitCollected,
  admitLocal,
  readEvidence,
  summarizeReplay,
} from "./testing/quality-admission";
import { newUiRecord } from "./testing/quality-ui-record";
import { randomUUID } from "node:crypto";
import { newQualityRecord } from "./testing/quality-record";
import { newDiagnosis } from "./testing/quality-diagnosis";
const sha = "a".repeat(40);
const dirs: string[] = [];
const directory = () => {
  const p = mkdtempSync(join(tmpdir(), "quality-admission-"));
  dirs.push(p);
  return p;
};
afterEach(() => {
  for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true });
});
function record() {
  const qualityRecord = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", job: "mcp", attempt: 2 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic role",
    untested: [],
  });
  qualityRecord.operations.push({
    state: "observed",
    replayable: true,
    missing: "none",
    observation: "success",
    action: {
      actor: "S1",
      tool: "get_job_posting",
      args: { jobId: null },
      bindings: [{ path: ["jobId"], ref: { name: "A", kind: "job" } }],
      captures: [],
      expect: "success",
      checks: ["job-owned"],
    },
    checks: [{ id: "job-owned", status: "violation" }],
  });
  qualityRecord.termination = "completed";
  return qualityRecord;
}
function fixture(qualityRecord: unknown = record(), patch: Record<string, unknown> = {}) {
  const source = {
    repo: "test/repo",
    workflow: "eval.yml",
    branch: "main",
    runId: 7,
    jobId: 10,
    attempt: 2,
    sha,
  };
  const envelope = {
    version: 1,
    kind: "quality-evidence" as const,
    source,
    payload: {
      version: 1,
      run: { id: 7, name: "trial" },
      job: { id: 10, name: "mcp" },
      record: qualityRecord,
      ...patch,
    },
  };
  const bytes = Buffer.from(JSON.stringify(envelope));
  const artifact = {
    id: 50,
    name: artifactName("quality-evidence", source),
    size_in_bytes: bytes.length,
    digest: hash(bytes),
    expired: false,
    expires_at: new Date(Date.now() + 86400000).toISOString(),
    workflow_run: {
      id: 7,
      head_sha: sha,
      head_branch: "main",
      repository_id: 1,
      head_repository_id: 1,
    },
  };
  const get = (path: string): unknown =>
    path === "repos/test/repo"
      ? { id: 1 }
      : path.includes("/artifacts?")
        ? { total_count: 1, artifacts: [artifact] }
        : path.includes("/jobs?")
          ? {
              total_count: 1,
              jobs: [
                {
                  id: 10,
                  run_id: 7,
                  run_attempt: 2,
                  name: "Workflow display name",
                  status: "completed",
                  conclusion: "failure",
                  steps: [],
                },
              ],
            }
          : {
              id: 7,
              run_attempt: 2,
              path: ".github/workflows/eval.yml",
              event: "schedule",
              head_branch: "main",
              head_sha: sha,
              status: "completed",
              conclusion: "failure",
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            };
  return {
    get,
    bytes,
    artifact,
    receipt: { id: 50, digest: hash(bytes), source, kind: "quality-evidence" as const },
  };
}
it("binds API-verified source to explicit logical names and retains a distinct local origin", () => {
  const qualityRecord = record(),
    artifactFixture = fixture(qualityRecord),
    dir = directory();
  const admitted = admitCollected(
    artifactFixture.get,
    () => artifactFixture.bytes,
    artifactFixture.receipt,
    dir,
  );
  expect(admitted).toMatchObject({
    record: qualityRecord,
    occurrence: qualityRecord.artifactId,
    origin: {
      kind: "github",
      source: artifactFixture.receipt.source,
      digest: artifactFixture.receipt.digest,
    },
  });
  const path = join(dir, "local.json");
  writeFileSync(path, JSON.stringify(qualityRecord));
  expect(admitLocal(path)).toMatchObject({ record: qualityRecord, origin: { kind: "local" } });
});
it("rejects forged receipt digest/source before accepting a producer claim", () => {
  const artifactFixture = fixture();
  for (const receipt of [
    { ...artifactFixture.receipt, digest: `sha256:${"0".repeat(64)}` },
    {
      ...artifactFixture.receipt,
      source: { ...artifactFixture.receipt.source, sha: "b".repeat(40) },
    },
    { ...artifactFixture.receipt, id: 51 },
  ])
    expect(() =>
      admitCollected(artifactFixture.get, () => artifactFixture.bytes, receipt, directory()),
    ).toThrow();
});
it("requires the binding and both discovery revisions even when the outer artifact is authentic", () => {
  for (const patch of [
    { run: { id: 8, name: "trial" } },
    { job: { id: 10, name: "other" } },
    { job: undefined },
    { record: { ...record(), executionSha: "b".repeat(40) } },
    { record: { ...record(), run: { id: "trial", job: "mcp", attempt: 1 } } },
  ]) {
    const artifactFixture = fixture(record(), patch);
    expect(() =>
      admitCollected(
        artifactFixture.get,
        () => artifactFixture.bytes,
        artifactFixture.receipt,
        directory(),
      ),
    ).toThrow();
  }
});
it("refuses forged, duplicate, unsupported checks and a claim after an unexecuted prefix", () => {
  const original = record();
  const op = original.operations[0]!;
  for (const changed of [
    { ...op, checks: [{ id: "forged", status: "violation" }] },
    { ...op, checks: [op.checks[0], op.checks[0]] },
    { ...op, action: { ...op.action, tool: "unknown" } },
    { ...op, action: { ...op.action, expect: "refusal" }, observation: "refusal" },
    { ...op, state: "sent", observation: null },
    { ...op, action: { ...op.action, args: { jobId: null, body: "Bearer synthetic-credential" } } },
    {
      ...op,
      action: {
        ...op.action,
        bindings: [{ path: ["jobId"], ref: { name: "future", kind: "job" } }],
      },
    },
  ])
    expect(() => readEvidence({ ...original, operations: [changed] })).toThrow();
  expect(() =>
    readEvidence({
      ...original,
      operations: [{ ...op, state: "sent", observation: null, checks: [] }, op],
    }),
  ).toThrow();
});
it("keeps the 256KiB record limit inside a verified envelope and for local files", () => {
  const qualityRecord = record();
  qualityRecord.purpose = "x".repeat(256 * 1024);
  const artifactFixture = fixture(qualityRecord);
  expect(() =>
    admitCollected(
      artifactFixture.get,
      () => artifactFixture.bytes,
      artifactFixture.receipt,
      directory(),
    ),
  ).toThrow();
  const p = join(directory(), "record.json");
  writeFileSync(p, artifactFixture.bytes);
  expect(() => admitLocal(p)).toThrow();
});
it("classifies only independently supported complete replay and keeps unknown usage", () => {
  const original = record(),
    passed = structuredClone(original);
  passed.operations[0]!.checks[0]!.status = "passed";
  expect(summarizeReplay(original, { record: original, cleanup: "passed" }, sha)).toMatchObject({
    status: "violation",
    completedChecks: 1,
    usage: { kind: "unknown" },
  });
  expect(summarizeReplay(original, { record: passed, cleanup: "passed" }, sha).status).toBe(
    "passed",
  );
  expect(summarizeReplay(original, { record: passed, cleanup: "failed" }, sha).status).toBe(
    "cleanup_pending",
  );
  for (const [termination, status] of [
    ["quota", "quota"],
    ["invalid_input", "model_misuse"],
    ["budget_stop", "budget_stop"],
    ["environment_error", "environment_error"],
  ] as const)
    expect(
      summarizeReplay(original, { record: { ...passed, termination }, cleanup: "passed" }, sha)
        .status,
    ).toBe(status);
  expect(
    summarizeReplay(original, { record: { ...passed, operations: [] }, cleanup: "passed" }, sha)
      .status,
  ).toBe("untested");
  for (const patch of [
    { executionSha: "b".repeat(40) },
    { artifactId: crypto.randomUUID() },
    {
      operations: [
        {
          ...passed.operations[0],
          action: { ...passed.operations[0]!.action, expect: "decline" },
          checks: [],
        },
      ],
    },
  ])
    expect(() =>
      summarizeReplay(original, { record: { ...passed, ...patch }, cleanup: "passed" }, sha),
    ).toThrow();
});
it("admits company interview evidence but refuses candidate, unrelated-tool and refusal claims", () => {
  const original = record();
  original.fixture.variant = "proposal";
  const op = original.operations[0]!;
  op.action = {
    actor: "S1",
    tool: "get_employer_thread",
    args: { threadId: null },
    bindings: [{ path: ["threadId"], ref: { name: "thread", kind: "thread" } }],
    captures: [],
    expect: "success",
    checks: ["interview-facts"],
  };
  op.checks = [{ id: "interview-facts", status: "passed" }];
  expect(readEvidence(original)).toEqual(original);
  for (const patch of [{ actor: "C1" }, { tool: "get_conversation" }, { expect: "refusal" }]) {
    expect(() =>
      readEvidence({
        ...original,
        operations: [{ ...op, action: { ...op.action, ...patch } }],
      }),
    ).toThrow("unsupported-claim");
  }
});
it("treats expected refusal and decline as party outcomes, not bugs", () => {
  for (const outcome of ["refusal", "decline"] as const) {
    const qualityRecord = record();
    const op = qualityRecord.operations[0]!;
    op.action.expect = outcome;
    op.observation = outcome;
    op.action.checks = [];
    op.checks = [];
    expect(
      summarizeReplay(qualityRecord, { record: qualityRecord, cleanup: "passed" }, sha).status,
    ).toBe(`expected_${outcome}`);
  }
});

it("retains owner termination when no replay record was produced and prioritizes failed cleanup", () => {
  const original = record();
  for (const [termination, status] of [
    ["budget_stop", "budget_stop"],
    ["quota", "quota"],
    ["invalid_input", "model_misuse"],
    ["unknown", "environment_error"],
  ] as const) {
    expect(summarizeReplay(original, { termination, cleanup: "passed" }, sha).status).toBe(status);
    expect(summarizeReplay(original, { termination, cleanup: "failed" }, sha).status).toBe(
      "cleanup_pending",
    );
  }
});

it("admits only supported claims and preserves the six-contract diagnosis vocabulary", () => {
  const qualityRecord = record();
  qualityRecord.fixture.variant = "proposal";
  const op = qualityRecord.operations[0]!;
  op.action = {
    actor: "C1",
    tool: "get_conversation",
    args: { personId: null, threadId: null },
    bindings: [
      { path: ["personId"], ref: { name: "C1", kind: "actor" } },
      { path: ["threadId"], ref: { name: "thread", kind: "thread" } },
    ],
    captures: [],
    expect: "success",
    checks: ["thread-facts", "thread-messages"],
  };
  op.checks = op.action.checks.map((id) => ({ id, status: "passed" }));
  expect(readEvidence(qualityRecord)).toEqual(qualityRecord);
  for (const patch of [
    { actor: "S2" },
    { tool: "list_jobs" },
    { expect: "refusal" },
    { args: { ...op.action.args, cursor: "next" } },
    { args: { ...op.action.args, limit: 1 } },
    { args: { ...op.action.args, status: "open" } },
    {
      bindings: [{ path: ["personId"], ref: { name: "C2", kind: "actor" } }, op.action.bindings[1]],
    },
  ])
    expect(() =>
      readEvidence({
        ...qualityRecord,
        operations: [{ ...op, action: { ...op.action, ...patch } }],
      }),
    ).toThrow();
  for (const actor of ["C1", "S1"] as const) {
    for (const limit of [undefined, 1, 20, 50]) {
      const list = structuredClone(qualityRecord);
      list.operations[0]!.action = {
        ...op.action,
        actor,
        tool: actor === "C1" ? "list_conversations" : "list_employer_threads",
        args: { ...(actor === "C1" && { personId: null }), ...(limit !== undefined && { limit }) },
        bindings: actor === "C1" ? [op.action.bindings[0]!] : [],
        checks: ["thread-facts"],
      };
      list.operations[0]!.checks = [{ id: "thread-facts", status: "passed" }];
      expect(readEvidence(list)).toEqual(list);
      for (const patch of [
        { limit: 0 },
        { limit: 51 },
        { limit: null },
        { cursor: "next" },
        { status: "open" },
      ]) {
        const invalid = structuredClone(list);
        Object.assign(invalid.operations[0]!.action.args!, patch);
        expect(() => readEvidence(invalid)).toThrow();
      }
    }
  }
  const changed = structuredClone(qualityRecord);
  changed.operations[0]!.action.checks = ["thread-facts"];
  changed.operations[0]!.checks.pop();
  expect(() => summarizeReplay(qualityRecord, { record: changed, cleanup: "passed" }, sha)).toThrow(
    "replay-action-mismatch",
  );
  qualityRecord.operations.push(record().operations[0]!);
  for (const check of ["message-persisted", "interest-persisted"] as const) {
    const additional = structuredClone(op);
    additional.action.checks = [check];
    qualityRecord.operations.push(additional);
  }
  const refused = structuredClone(op);
  refused.action = {
    ...op.action,
    tool: "save_thread_workstate",
    expect: "refusal",
    checks: ["refusal-no-effects"],
  };
  refused.observation = "refusal";
  refused.checks = [{ id: "refusal-no-effects", status: "passed" }];
  expect(readEvidence({ ...qualityRecord, operations: [refused] })).toBeDefined();
  // A typed refusal of any tool may carry the claim.
  for (const tool of ["reply_to_conversation", "reply_to_candidate", "get_conversation"])
    expect(
      readEvidence({
        ...qualityRecord,
        operations: [{ ...refused, action: { ...refused.action, tool } }],
      }),
    ).toBeDefined();
  for (const patch of [{ expect: "success" }, { expect: "decline" }])
    expect(() =>
      readEvidence({
        ...qualityRecord,
        operations: [{ ...refused, action: { ...refused.action, ...patch } }],
      }),
    ).toThrow();
  qualityRecord.operations.push(refused);
  expect(
    newDiagnosis(
      {
        record: qualityRecord,
        occurrence: qualityRecord.artifactId,
        origin: { kind: "local" },
        evidence: { path: "record.json", digest: `sha256:${"a".repeat(64)}` },
      },
      "record.json",
      false,
    ).contracts,
  ).toHaveLength(6);
});

it("preserves producer-reported measured usage when returned evidence contains it", () => {
  const qualityRecord = record();
  qualityRecord.runtime.usage = { kind: "measured", tokens: 17 };
  expect(
    summarizeReplay(qualityRecord, { record: qualityRecord, cleanup: "passed" }, sha).usage,
  ).toEqual({
    kind: "measured",
    tokens: 17,
  });
});

it("rejects non-string workstate status claims without coercion", () => {
  const qualityRecord = record();
  qualityRecord.fixture.variant = "chat";
  const op = qualityRecord.operations[0]!;
  op.action = {
    actor: "S1",
    tool: "save_thread_workstate",
    args: { threadId: null, status: "open" },
    bindings: [{ path: ["threadId"], ref: { name: "thread", kind: "thread" } }],
    captures: [],
    expect: "success",
    checks: ["workstate-patch"],
  };
  op.checks = [{ id: "workstate-patch", status: "passed" }];
  expect(readEvidence(qualityRecord)).toEqual(qualityRecord);
  for (const status of [["open"], [["open"]], null, true, 1, {}, "unknown"]) {
    const invalid = structuredClone(qualityRecord);
    invalid.operations[0]!.action.args!.status = status;
    expect(() => readEvidence(invalid)).toThrow("unsupported-claim");
  }
});

it("binds UI artifact admission to its explicit trial occurrence", () => {
  const source = newUiRecord({
    trialId: randomUUID(),
    sourceSha: sha,
    executionSha: sha,
    purpose: "Discuss work",
    fixture: {
      version: "party-world-1",
      variant: "chat",
      seed: 7,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
  });
  for (const trialId of [undefined, randomUUID(), source.trialId]) {
    const artifact = fixture(source, { trialId });
    const admit = () =>
      admitCollected(artifact.get, () => artifact.bytes, artifact.receipt, directory());
    if (trialId === source.trialId)
      expect(admit()).toMatchObject({ record: source, occurrence: source.trialId });
    else expect(admit).toThrow("producer-binding-mismatch");
  }
});
