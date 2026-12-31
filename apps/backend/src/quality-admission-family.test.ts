import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readUiRecord } from "./testing/quality-ui-record";
import { newQualityRecord } from "./testing/quality-record";
import {
  readEvidence,
  evidenceOperations,
  evidenceMetadata,
  admitLocal,
  summarizeReplay,
  unreplayableReason,
} from "./testing/quality-admission";
import {
  mcpBase,
  mcpOriginal,
  mixedOriginal,
  uiOriginal,
  uiViolationOriginal,
} from "./testing/quality-replayability-fixture";
import { newDiagnosis, finishDiagnosis } from "./testing/quality-diagnosis";
import { confirmCause } from "./testing/quality-cause";
const sha = "a".repeat(40),
  next = "b".repeat(40);
test("strict UI originals reach common admission, diagnosis and UI cause without changing the record", () => {
  const root = mkdtempSync(join(tmpdir(), "family-admission-"));
  try {
    const source = uiOriginal(sha, "completed"),
      file = join(root, "source.json");
    writeFileSync(file, JSON.stringify(source));
    const admitted = admitLocal(file);
    expect(admitted.record).toEqual(source);
    expect(admitted.occurrence).toBe(source.trialId);
    const replay = {
      ...source,
      executionSha: next,
      capture: null,
      termination: "incomplete" as const,
    };
    const result = {
      record: replay,
      cleanup: "passed",
      completeOperations: true,
      checks: [{ operation: 1, contract: "ui-message", status: "violation" }],
    };
    expect(summarizeReplay(source, result, next)).toMatchObject({
      status: "violation",
      completedChecks: 1,
      violations: [{ operation: 1, contract: "ui-message" }],
    });
    const diagnosis = newDiagnosis(admitted, "source.json", false);
    expect(diagnosis.contracts).toEqual(["ui-message"]);
    diagnosis.mainSha = next;
    diagnosis.resolvedMainSha = next;
    diagnosis.attempts = [
      {
        revision: "source",
        result: summarizeReplay(
          source,
          { ...result, record: { ...replay, executionSha: sha } },
          sha,
        ),
      },
      { revision: "main", result: summarizeReplay(source, result, next) },
    ];
    const settled = finishDiagnosis(diagnosis);
    expect(settled.classification).toBe("bug");
    const path = "apps/web/app/routes/conversation.tsx",
      quote = "return { persisted: false };";
    const answer = {
      status: "confirmed",
      sha: next,
      operation: 1,
      contract: "ui-message",
      path,
      quote,
    };
    expect(
      confirmCause(answer, admitted, settled, {
        [path]: `export async function action() { ${quote} }`,
      })?.occurrence,
    ).toBe(source.trialId);
    expect(() =>
      confirmCause(answer, admitted, settled, {
        [path]: `// ${quote}\nexport function action() { return null; }`,
      }),
    ).toThrow();
    for (const mutate of [
      (value: typeof result) => {
        value.record.operations[0]!.action.args.text = "changed";
      },
      (value: typeof result) => {
        value.checks[0]!.operation = 0;
      },
      (value: typeof result) => {
        value.record.trialId = randomUUID();
      },
      (value: typeof result) => {
        value.record.operations.pop();
      },
    ]) {
      const changed = structuredClone(result);
      mutate(changed);
      expect(() => summarizeReplay(source, changed, next)).toThrow();
    }
    for (const [patch, status] of [
      [{ checks: [] }, "untested"],
      [{ cleanup: "failed" }, "cleanup_pending"],
      [{ termination: "environment_error" }, "environment_error"],
      [{ termination: "budget_stop" }, "budget_stop"],
    ] as const)
      expect(summarizeReplay(source, { ...result, ...patch }, next).status).toBe(status);
    expect(() => readEvidence({ ...source, extra: true })).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mixed evidence binds full surface order, slot SQL claims and both component identities", () => {
  const ui = uiOriginal(sha, "completed");
  const mcp = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: ui.fixture,
    run: { id: "trial", job: "mixed", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Discuss work",
    untested: [],
  });
  mcp.operations.push({
    state: "observed",
    replayable: true,
    observation: "success",
    missing: "none",
    action: {
      actor: "S1",
      tool: "propose_conversation_interview_slot",
      args: {},
      bindings: [],
      captures: [{ path: ["slot", "slotId"], ref: { kind: "slot", name: "offered" } }],
      expect: "success",
      checks: ["interview-facts"],
    },
    checks: [{ id: "interview-facts", status: "passed" }],
  });
  ui.operations[1]!.action = {
    tool: "browser_click",
    args: {},
    target: [{ by: "role", role: "button", name: "Accept" }],
  };
  const source = readEvidence({
    schemaVersion: "mixed-1",
    trialId: ui.trialId,
    mcp,
    ui,
    order: [
      { surface: "mcp", index: 0 },
      { surface: "ui", index: 0 },
      { surface: "ui", index: 1, slot: { ref: "offered", status: "passed" } },
    ],
    termination: "completed",
    cleanup: "passed",
  });
  if (source.schemaVersion !== "mixed-1") throw new Error("family");
  source.mcp.runtime.usage = { kind: "measured", tokens: 137 };
  source.ui.consumption.usage = 137;
  expect(evidenceMetadata(source).usage).toEqual({ kind: "measured", tokens: 137 });
  source.ui.consumption.usage = "unknown";
  expect(evidenceMetadata(source).usage).toEqual({ kind: "measured", tokens: 137 });
  source.mcp.runtime.usage = { kind: "unknown" };
  source.ui.consumption.usage = 137;
  expect(evidenceMetadata(source).usage).toEqual({ kind: "unknown" });
  expect(evidenceOperations(source)).toHaveLength(3);
  const replay = structuredClone(source);
  replay.mcp.executionSha = next;
  replay.ui.executionSha = next;
  replay.order[2]!.slot!.status = "violation";
  expect(summarizeReplay(source, { record: replay, cleanup: "passed" }, next)).toMatchObject({
    status: "violation",
    completedChecks: 2,
    violations: [{ operation: 2, contract: "ui-slot-response" }],
  });
  const changed = structuredClone(replay);
  changed.order = [changed.order[1]!, changed.order[0]!, changed.order[2]!];
  expect(() => summarizeReplay(source, { record: changed, cleanup: "passed" }, next)).toThrow(
    "replay-action-mismatch",
  );
  expect(() => readEvidence({ ...source, trialId: randomUUID() })).toThrow();
});

test("a chat discovery that completed with a message violation is replayable, shows the violation and is summarized from its replay", () => {
  const source = uiViolationOriginal(sha);
  expect(readUiRecord(source)).toEqual(source);
  expect(unreplayableReason(source)).toBeUndefined();
  expect(evidenceOperations(source).at(-1)?.checks).toEqual([
    { id: "ui-message", status: "violation" },
  ]);
  // Without the observed send, a completed record without a capture is refused.
  const unsent = structuredClone(source);
  const click = unsent.operations[1];
  if (click?.action.tool !== "browser_click" || !click.action.target) throw new Error("click");
  click.action.target = [{ by: "role", role: "button", name: "Cancel", exact: true }];
  expect(() => readUiRecord(unsent)).toThrow();
  const replay = { ...source, executionSha: next, termination: "incomplete" as const };
  const reproduced = {
    record: replay,
    cleanup: "passed",
    completeOperations: true,
    checks: [{ operation: 2, contract: "ui-message", status: "violation" }],
  };
  expect(summarizeReplay(source, reproduced, next)).toMatchObject({
    status: "violation",
    completedChecks: 1,
    violations: [{ operation: 2, contract: "ui-message" }],
  });
  // A replay that does not reproduce the defect passes with its own capture.
  const passed = {
    ...reproduced,
    record: {
      ...replay,
      // The replay's screen after the send shows the own row the original missed.
      operations: source.operations.map((op, index) =>
        index === 2
          ? { ...op, observation: uiOriginal(sha, "completed").operations[1]?.observation ?? null }
          : op,
      ),
      termination: "completed" as const,
      capture: {
        actor: "self" as const,
        thread: "conversation" as const,
        body: "Hello",
        saved: 1 as const,
      },
    },
    checks: [{ operation: 2, contract: "ui-message", status: "passed" }],
  };
  expect(summarizeReplay(source, passed, next)).toMatchObject({ status: "passed", violations: [] });
  // The replay's capture must be the body the original typed.
  const other = structuredClone(passed);
  other.record.operations = other.record.operations.map((op, index) =>
    index === 2 ? JSON.parse(JSON.stringify(op).replaceAll('"Hello"', '"Other terms"')) : op,
  );
  if (other.record.capture) other.record.capture.body = "Other terms";
  expect(() => summarizeReplay(source, other, next)).toThrow("replay-capture-mismatch");
});

test("an original says by itself whether a replay can run: surface families by their termination, MCP by its operations", () => {
  for (const original of [uiOriginal, mixedOriginal]) {
    expect(unreplayableReason(original(sha, "completed"))).toBeUndefined();
    for (const termination of ["incomplete", "budget_stop", "running"] as const)
      expect(unreplayableReason(original(sha, termination))).toBe("discovery-incomplete");
  }
  const base = mcpBase(sha);
  // Observed operations before the unobserved one change nothing.
  for (const last of ["sent", "prepared", "redacted"] as const)
    for (const termination of ["completed", "budget_stop", "environment_error"] as const)
      for (const before of [0, 2])
        expect(unreplayableReason(mcpOriginal(base, last, termination, before))).toBe(
          "operation-unobserved",
        );
  // The termination never decides an MCP original: a stopped discovery whose
  // operations were all observed replays to the end, and one without operations
  // still reaches the replay that classifies it.
  for (const last of ["observed", "none"] as const)
    for (const termination of ["completed", "budget_stop", "quota", "invalid_input"] as const)
      expect(unreplayableReason(mcpOriginal(base, last, termination, 2))).toBeUndefined();
});

test("a replay the entrance never started is untested, whatever the original's family", () => {
  const refused = { verdict: "incomplete", termination: "unmeasured", cleanup: "passed" };
  for (const original of [
    uiOriginal(sha, "incomplete"),
    mixedOriginal(sha, "budget_stop"),
    mcpOriginal(mcpBase(sha), "sent", "budget_stop"),
  ])
    expect(summarizeReplay(original, refused, next)).toEqual({
      sha: next,
      status: "untested",
      completedChecks: 0,
      violations: [],
      usage: { kind: "unknown" },
    });
  const original = mcpOriginal(mcpBase(sha), "sent", "budget_stop");
  expect(summarizeReplay(original, { ...refused, cleanup: "failed" }, next).status).toBe(
    "cleanup_pending",
  );
  expect(summarizeReplay(original, { ...refused, termination: "other" }, next).status).toBe(
    "environment_error",
  );
});
