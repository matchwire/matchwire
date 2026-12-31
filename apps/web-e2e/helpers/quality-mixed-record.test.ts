import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { newQualityRecord } from "../../backend/src/testing/quality-record.ts";
import { newUiRecord } from "./quality-ui-record.ts";
import { readMixedRecord, type MixedRecord } from "./quality-mixed-record.ts";
import { checkUiMessage } from "./quality-ui-runtime.ts";
import {
  readEvidence,
  summarizeReplay,
  type Admission,
} from "../../backend/src/testing/quality-admission.ts";
import { newDiagnosis, finishDiagnosis } from "../../backend/src/testing/quality-diagnosis.ts";
import { writeDiagnosed } from "../../backend/src/testing/quality-write.ts";

function fixture(): MixedRecord {
  const trialId = randomUUID();
  const world = {
    version: "party-world-1" as const,
    variant: "chat" as const,
    seed: 7,
    clock: { kind: "relative" as const, anchor: new Date().toISOString(), offsetMs: 0 as const },
  };
  const mcp = newQualityRecord({
    sourceSha: "a".repeat(40),
    executionSha: "a".repeat(40),
    fixture: world,
    run: { id: "local", attempt: 1, job: "mixed" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Arrange an interview",
    untested: [],
  });
  mcp.operations.push({
    action: {
      actor: "S1",
      tool: "list_employer_threads",
      args: {},
      bindings: [],
      captures: [],
      expect: "success",
      checks: [],
    },
    state: "observed",
    replayable: true,
    missing: "none",
    observation: "success",
    checks: [],
  });
  const ui = newUiRecord({
    trialId,
    sourceSha: mcp.sourceSha,
    executionSha: mcp.executionSha,
    fixture: world,
    purpose: "Consider the proposed interview",
  });
  ui.operations.push({
    sequence: 1,
    action: { tool: "browser_snapshot", args: {} },
    state: "observed",
    replayable: true,
    observation: { path: "/decisions", screen: [] },
  });
  return {
    schemaVersion: "mixed-1",
    trialId,
    mcp,
    ui,
    order: [
      { surface: "mcp", index: 0 },
      { surface: "ui", index: 0 },
    ],
    termination: "completed",
    cleanup: "passed",
  };
}
test("one closed family binds both actors, fixture, identity and every ordered operation", () => {
  const source = fixture();
  assert.deepEqual(readMixedRecord(source), source);
  for (const mutate of [
    (r: MixedRecord) => {
      r.ui.fixture.seed++;
    },
    (r: MixedRecord) => {
      r.ui.fixture.clock.anchor = new Date(Date.now() + 1).toISOString();
    },
    (r: MixedRecord) => {
      r.ui.executionSha = "b".repeat(40);
    },
    (r: MixedRecord) => {
      r.ui.trialId = randomUUID();
    },
    (r: MixedRecord) => {
      r.mcp.operations[0]!.action.actor = "C1";
    },
    (r: MixedRecord) => {
      r.order.pop();
    },
    (r: MixedRecord) => {
      r.order.push(r.order[0]!);
    },
    (r: MixedRecord) => {
      r.cleanup = "failed";
    },
    (r: MixedRecord) => {
      r.ui.operations[0]!.state = "sent";
      r.ui.operations[0]!.observation = null;
      r.ui.operations[0]!.replayable = false;
    },
  ]) {
    const changed = structuredClone(source);
    mutate(changed);
    assert.throws(() => readMixedRecord(changed));
  }
  assert.throws(() => readMixedRecord({ ...source, privateSession: "forbidden" }));
});
test("an uncertain surface stops the total order and remains incomplete", () => {
  const source = fixture();
  source.termination = "incomplete";
  const operation = source.ui.operations[0]!;
  operation.state = "sent";
  operation.observation = null;
  operation.replayable = false;
  assert.deepEqual(readMixedRecord(source), source);
  source.order.reverse();
  assert.throws(() => readMixedRecord(source));
});

test("an unsent draft or unobserved send cannot reach the bug writer, while an observed lost reply remains a violation", async () => {
  for (const stage of ["draft", "sent", "observed"] as const) {
    const source = fixture();
    const ui = source.ui;
    ui.operations.push({
      sequence: 2,
      state: "observed",
      replayable: true,
      action: {
        tool: "browser_type",
        args: { text: "Unsent draft" },
        target: [{ by: "role", role: "textbox", name: "Reply" }],
      },
      observation: { path: "/conversations/{thread}", status: "acknowledged" },
    });
    if (stage !== "draft")
      ui.operations.push({
        sequence: 3,
        state: "observed",
        replayable: true,
        action: {
          tool: "browser_click",
          args: {},
          target: [{ by: "role", role: "button", name: "Send reply" }],
        },
        observation: { path: "/conversations/{thread}", status: "acknowledged" },
      });
    if (stage === "observed")
      ui.operations.push({
        sequence: 4,
        state: "observed",
        replayable: true,
        action: { tool: "browser_snapshot", args: {} },
        observation: { path: "/conversations/{thread}", screen: [] },
      });
    ui.consumption.actorCalls = ui.operations.length;
    source.order = [
      { surface: "mcp", index: 0 },
      ...ui.operations.map((_, index) => ({ surface: "ui" as const, index })),
    ];
    const session = {
      oracle: async () => {
        throw new Error("unexpected SQL call");
      },
    };
    const status = await checkUiMessage(session, ui, "Unsent draft");
    assert.equal(status, stage === "observed" ? "violation" : "untested");
    source.order.at(-1)!.message = { body: "Unsent draft", status };
    const record = readEvidence(source);
    const summary = summarizeReplay(record, { record, cleanup: "passed" }, source.mcp.sourceSha);
    assert.equal(summary.status, stage === "observed" ? "violation" : "untested");
    if (stage === "observed") continue;
    const forged = structuredClone(source);
    forged.order.at(-1)!.message!.status = "violation";
    assert.throws(() => readEvidence(forged));
    const admission: Admission = {
      record,
      occurrence: source.trialId,
      origin: { kind: "local" },
      evidence: { path: "unused", digest: `sha256:${"a".repeat(64)}` },
    };
    const diagnosis = newDiagnosis(admission, "original.json", false);
    diagnosis.mainSha = source.mcp.sourceSha;
    diagnosis.attempts = [
      { revision: "source", result: summary },
      { revision: "main", result: summary },
    ];
    const finished = finishDiagnosis(diagnosis);
    assert.equal(finished.classification, "untested");
    const unexpected = async (): Promise<never> => {
      throw new Error("unexpected writer mutation");
    };
    const written = await writeDiagnosed(
      admission,
      finished,
      {
        repo: "example/repo",
        repository: { isolatedProof: true },
        writer: { inspect: unexpected, run: unexpected, recover: unexpected },
        attribute: unexpected,
        existingPrs: unexpected,
      },
      [],
      { state: "absent" },
    );
    assert.equal(written.state, "pending");
  }
});

test("surface replay preserves budget and environment stops and never clears failed cleanup", () => {
  const mixed = fixture();
  for (const original of [mixed, mixed.ui]) {
    for (const termination of ["budget_stop", "environment_error", "recording_error"] as const) {
      assert.equal(
        summarizeReplay(original, { termination, cleanup: "passed" }, mixed.mcp.sourceSha).status,
        termination === "budget_stop" ? "budget_stop" : "environment_error",
      );
      assert.equal(
        summarizeReplay(original, { termination, cleanup: "failed" }, mixed.mcp.sourceSha).status,
        "cleanup_pending",
      );
    }
    const stopped = { ...structuredClone(original), termination: "budget_stop" as const };
    assert.equal(
      summarizeReplay(original, { record: stopped, cleanup: "passed" }, mixed.mcp.sourceSha).status,
      "budget_stop",
    );
    const failed = { ...stopped, cleanup: "failed" as const };
    assert.equal(
      summarizeReplay(original, { record: failed, cleanup: "passed" }, mixed.mcp.sourceSha).status,
      "cleanup_pending",
    );
  }
});

test("a calendar block's binding names an earlier slot capture and adds no check", () => {
  const source = fixture();
  source.mcp.operations[0]!.action = {
    actor: "S1",
    tool: "propose_conversation_interview_slot",
    args: {
      personId: null,
      jobId: null,
      startsAt: new Date(Date.now() + 86400000).toISOString(),
      endsAt: new Date(Date.now() + 90000000).toISOString(),
    },
    bindings: [
      { path: ["personId"], ref: { name: "C1", kind: "actor" } },
      { path: ["jobId"], ref: { name: "A", kind: "job" } },
    ],
    captures: [{ path: ["slot", "slotId"], ref: { name: "slot1", kind: "slot" } }],
    expect: "success",
    checks: [],
  };
  source.ui.operations.push({
    sequence: 2,
    action: {
      tool: "browser_click",
      args: {},
      target: [{ by: "role", role: "button", name: "Interview (proposed) 12/3(Thu)10:00–11:00" }],
    },
    state: "observed",
    replayable: true,
    observation: { path: "/calendar", status: "acknowledged" },
  });
  source.ui.consumption.actorCalls = source.ui.operations.length;
  source.order.push({ surface: "ui", index: 1, locate: { ref: "slot1" } });
  assert.deepEqual(readMixedRecord(source), source);
  // A record written before the binding existed reads unchanged beside it.
  const plain = fixture();
  assert.deepEqual(readMixedRecord(structuredClone(plain)), plain);
  for (const mutate of [
    (r: MixedRecord) => {
      r.order.at(-1)!.locate!.ref = "slot2";
    },
    (r: MixedRecord) => {
      r.order.at(-1)!.slot = { ref: "slot1", status: "untested" };
    },
    (r: MixedRecord) => {
      r.order[0]!.locate = { ref: "slot1" };
    },
    (r: MixedRecord) => {
      r.order = [r.order[1]!, r.order[0]!, r.order[2]!];
      r.order[0]!.locate = { ref: "slot1" };
      delete r.order[2]!.locate;
    },
  ]) {
    const changed = structuredClone(source);
    mutate(changed);
    assert.throws(() => readMixedRecord(changed));
  }
  const record = readEvidence(source);
  const plainRecord = readEvidence(plain);
  const bound = summarizeReplay(record, { record, cleanup: "passed" }, source.mcp.sourceSha);
  const unbound = summarizeReplay(
    plainRecord,
    { record: plainRecord, cleanup: "passed" },
    plain.mcp.sourceSha,
  );
  assert.equal(bound.completedChecks, unbound.completedChecks);
  assert.equal(bound.status, unbound.status);
  assert.deepEqual(bound.violations, []);
});
