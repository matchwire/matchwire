import { expect, it } from "vitest";
import {
  actionSchema,
  newQualityRecord,
  readQualityRecord,
  serializeQualityRecord,
  resolveAction,
  resultOf,
  operationCoverage,
  type RecordedAction,
} from "./testing/quality-record";
import { traceSchema } from "./testing/quality-trace";
const sha = "a".repeat(40);
export const record = () =>
  newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Discuss office days using synthetic information",
    untested: ["matching-index"],
  });
const action = (): RecordedAction => ({
  actor: "C1",
  tool: "example",
  args: {
    personId: null,
    nested: [
      null,
      { body: "12345678-1234-4123-8123-123456789abc", values: [1, true, "arbitrary prose"] },
    ],
    body: "12345678-1234-4123-8123-123456789abc",
  },
  bindings: [{ path: ["personId"], ref: { kind: "actor", name: "C1" } }],
  captures: [],
  checks: [],
  expect: "success",
});
it("counts checked operations once and keeps unknown, partial and zero coverage explicit", () => {
  const qualityRecord = record();
  expect(operationCoverage(qualityRecord)).toEqual({
    total: 0,
    observed: 0,
    checked: 0,
    unchecked: 0,
    uncheckedFraction: null,
  });
  for (const [state, replayable, checks, checked] of [
    ["observed", true, ["passed", "passed"], 1],
    ["observed", true, ["violation", "untested"], 1],
    ["observed", true, ["untested"], 0],
    ["observed", true, [], 0],
    ["observed", false, ["passed"], 0],
    ["prepared", true, [], 0],
    ["sent", true, [], 0],
  ] as const) {
    qualityRecord.operations = [
      {
        action: action(),
        state,
        replayable,
        missing: replayable ? "none" : "capture",
        observation: state === "observed" ? "success" : null,
        checks: checks.map((status) => ({ id: "thread-facts", status })),
      },
    ];
    expect(resultOf(qualityRecord).operationCoverage).toEqual({
      total: 1,
      observed: state === "observed" ? 1 : 0,
      checked,
      unchecked: 1 - checked,
      uncheckedFraction: 1 - checked,
    });
  }
});
it("preserves arrays, nesting, null, free prose and ID-looking literal text without heuristic substitution", () => {
  const resolved = resolveAction(
    action(),
    new Map([["C1", { kind: "actor", value: "12345678-1234-4123-8123-123456789abc" }]]),
  );
  expect(resolved).toEqual({ ...action().args, personId: "12345678-1234-4123-8123-123456789abc" });
  expect(action().args?.personId).toBeNull();
});
it("rejects missing, ambiguous, forward and duplicate logical bindings/captures", () => {
  expect(() => resolveAction(action(), new Map())).toThrow();
  const ref = new Map([["C1", { kind: "actor" as const, value: "a" }]]);
  const duplicate = action();
  duplicate.bindings.push(duplicate.bindings[0]!);
  expect(() => resolveAction(duplicate, ref)).toThrow();
  const wrong = action();
  wrong.bindings[0]!.path = ["body"];
  expect(() => resolveAction(wrong, ref)).toThrow();
  const qualityRecord = record();
  const recordedAction = action();
  recordedAction.bindings[0]!.ref.name = "future";
  qualityRecord.operations.push({
    action: recordedAction,
    state: "observed",
    replayable: true,
    missing: "none",
    observation: "success",
    checks: [],
  });
  expect(() => readQualityRecord(qualityRecord)).toThrow();
  recordedAction.bindings = [];
  recordedAction.captures = [
    { path: ["jobId"], ref: { name: "same", kind: "job" } },
    { path: ["jobId"], ref: { name: "same", kind: "job" } },
  ];
  expect(() => readQualityRecord(qualityRecord)).toThrow();
});
it.each([
  { headers: { Authorization: "Bearer synthetic" } },
  { cookie: "sid=synthetic" },
  { storageState: { origins: [] } },
  { rawProviderOutput: "synthetic" },
  { networkDump: [] },
  { body: "Database is postgresql://user:password@127.0.0.1/test" },
  { nested: ["hello Bearer synthetic-token", null] },
  { body: "access_token=hidden-value" },
])(
  "refuses unsafe synthetic persistence without narrowing safe prose to a whitelist: %j",
  (args) => {
    const qualityRecord = record();
    qualityRecord.operations.push({
      action: { ...action(), args: JSON.parse(JSON.stringify(args)), bindings: [] },
      state: "prepared",
      replayable: true,
      missing: "none",
      observation: null,
      checks: [],
    });
    expect(() => serializeQualityRecord(qualityRecord)).toThrow();
  },
);
it("scans all retained strings against known secrets and preserves stable identity", () => {
  const qualityRecord = record();
  qualityRecord.purpose = "Unlisted synthetic prose is useful";
  expect(readQualityRecord(qualityRecord)).toEqual(qualityRecord);
  const once = serializeQualityRecord(qualityRecord);
  expect(serializeQualityRecord(readQualityRecord(JSON.parse(once)))).toBe(once);
  qualityRecord.untested.push("secret-sentinel inside prose");
  expect(() => serializeQualityRecord(qualityRecord, ["secret-sentinel"])).toThrow();
  expect(traceSchema.safeParse(record()).success).toBe(false);
  expect(actionSchema.safeParse({ ...action(), headers: {} }).success).toBe(false);
});
it("never passes zero checks and preserves a measured violation after quota or cleanup failure", () => {
  const qualityRecord = record();
  qualityRecord.termination = "completed";
  expect(resultOf(qualityRecord).verdict).toBe("incomplete");
  qualityRecord.operations.push({
    action: action(),
    state: "observed",
    replayable: true,
    missing: "none",
    observation: "success",
    checks: [{ id: "job-owned", status: "violation" }],
  });
  for (const termination of [
    "quota",
    "environment_error",
    "recording_error",
    "budget_stop",
  ] as const) {
    qualityRecord.termination = termination;
    expect(resultOf(qualityRecord)).toMatchObject({ verdict: "contract_violation", termination });
  }
});
it("refuses impossible state ordering and preserves sent-but-unknown as distinct from observed", () => {
  const qualityRecord = record();
  const op = {
    action: action(),
    state: "sent" as const,
    replayable: true,
    missing: "none" as const,
    observation: null,
    checks: [],
  };
  qualityRecord.operations.push(op);
  expect(readQualityRecord(qualityRecord).operations[0]?.state).toBe("sent");
  qualityRecord.operations.push(op);
  expect(() => readQualityRecord(qualityRecord)).toThrow();
});

it("requires explicit semantic ID bindings while preserving the same UUID inside prose", () => {
  const a = action();
  a.args!.personId = "12345678-1234-4123-8123-123456789abc";
  a.bindings = [];
  expect(() => resolveAction(a, new Map())).toThrow("ID requires");
  const qualityRecord = record();
  qualityRecord.operations.push({
    action: action(),
    state: "sent",
    replayable: true,
    missing: "none",
    observation: null,
    checks: [],
  });
  qualityRecord.termination = "completed";
  expect(resultOf(qualityRecord).verdict).toBe("incomplete");
});
