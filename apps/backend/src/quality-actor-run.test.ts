import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { DOCUMENT_BYTES, STORE_BYTES } from "@matchwire/evals/quality-storage";
import {
  actorAbortStatus,
  actorJobBudget,
  actorMayCall,
  assertActorCheckpoint,
  actorSessionExists,
  actorTrialComplete,
  saveActorCheckpoint,
} from "./testing/quality-actor-run";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
it("refuses missing, foreign and rolled-back checkpoints before continuation", () => {
  const root = mkdtempSync(join(tmpdir(), "actor-checkpoint-test-"));
  roots.push(root);
  const first = saveActorCheckpoint(root, { trial: "one", consumed: 1 });
  const second = saveActorCheckpoint(root, { trial: "one", consumed: 2 });
  expect(() => assertActorCheckpoint(root, second)).not.toThrow();
  expect(() => assertActorCheckpoint(root, first)).toThrow("checkpoint_mismatch");
  saveActorCheckpoint(root, { trial: "other", consumed: 2 });
  expect(() => assertActorCheckpoint(root, second)).toThrow("checkpoint_mismatch");
  rmSync(join(root, "checkpoint.json"));
  expect(() => assertActorCheckpoint(root, second)).toThrow();
  writeFileSync(join(root, "other.jsonl"), "{}");
  expect(actorSessionExists(root, "own")).toBe(false);
  writeFileSync(join(root, "own.jsonl"), "{}");
  expect(actorSessionExists(root, "own")).toBe(true);
});
it("requires actual admission and full replay with checked operations before completion", () => {
  const summary = {
    status: "completed",
    discoveryOperations: 3,
    replayedOperations: 3,
    replay: { status: "passed", completedChecks: 1 },
    actorCalls: { C1: 2, S1: 1 },
    freeFormBodies: 1,
    turns: [
      { actor: "C1", resumed: false, result: { status: "success" } },
      { actor: "S1", resumed: false, result: { status: "success" } },
      { actor: "C1", resumed: true, result: { status: "success" } },
    ],
  };
  expect(actorTrialComplete(summary)).toBe(true);
  expect(actorTrialComplete({ ...summary, replayedOperations: 2 })).toBe(false);
  expect(
    actorTrialComplete({ ...summary, replay: { status: "cleanup_pending", completedChecks: 1 } }),
  ).toBe(false);
  expect(actorTrialComplete({ ...summary, replay: { status: "passed", completedChecks: 0 } })).toBe(
    false,
  );
  expect(actorTrialComplete({ ...summary, status: "quota" })).toBe(false);
});
it("enforces the existing document and retained-store capacity on every checkpoint", () => {
  const root = mkdtempSync(join(tmpdir(), "actor-store-test-"));
  roots.push(root);
  saveActorCheckpoint(root, { remaining: 1 });
  expect(() => saveActorCheckpoint(root, { value: "x".repeat(DOCUMENT_BYTES) })).toThrow(
    "storage-capacity-exceeded",
  );
  const held = join(root, "held");
  writeFileSync(held, "");
  truncateSync(held, STORE_BYTES);
  expect(() => saveActorCheckpoint(root, { remaining: 0 })).toThrow("storage-capacity-exceeded");
});
it("caps the owned supervisor at 45 minutes and admits shorter controlled experiments", () => {
  expect(actorJobBudget(undefined)).toBe(2_700_000);
  expect(actorJobBudget("1")).toBe(1);
  for (const invalid of ["0", "2700001", "NaN", "1.5"])
    expect(() => actorJobBudget(invalid)).toThrow();
});
it("admits exactly 100 calls and closes the boundary on response, time or cancellation exhaustion", () => {
  const consumption = { responses: 30, toolCalls: 0, remainingMs: 1 };
  for (; consumption.toolCalls < 100; consumption.toolCalls++)
    expect(actorMayCall(consumption, false)).toBe(true);
  expect(actorMayCall(consumption, false)).toBe(false);
  for (const patch of [
    { toolCalls: 99, responses: 31 },
    { toolCalls: 99, remainingMs: 0 },
  ])
    expect(actorMayCall({ ...consumption, ...patch }, false)).toBe(false);
  expect(actorMayCall({ ...consumption, toolCalls: 0 }, true)).toBe(false);
});
it("attributes an aborted turn to its cause instead of the budget", () => {
  expect(actorAbortStatus("budget_stop", undefined)).toBe("budget_stop");
  expect(actorAbortStatus("budget_stop", "interrupted")).toBe("interrupted");
  expect(actorAbortStatus("budget_stop", "recording_error")).toBe("recording_error");
  expect(actorAbortStatus("success", "interrupted")).toBe("success");
});
