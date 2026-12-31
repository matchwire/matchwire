import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHECKS,
  PLAN,
  parseReplay,
  type JourneyResult,
} from "../../backend/src/testing/quality-fixed-record.ts";
const record: JourneyResult = {
  plan: PLAN,
  sourceSha: "a".repeat(40),
  executionSha: "b".repeat(40),
  requestedChecks: CHECKS.length,
  completedChecks: CHECKS.length,
  failedCheck: null,
  termination: "passed",
  cleanup: "passed",
};
test("replay is a finite logical plan, rejects arbitrary text, nested actions, omissions and false passes", () => {
  assert.deepEqual(parseReplay(JSON.parse(JSON.stringify(record))), record);
  for (const malformed of [
    { ...record, credentials: "sentinel-do-not-save" },
    {
      ...record,
      plan: { ...PLAN, messages: { ...PLAN.messages, candidateAgent: "sentinel-do-not-save" } },
    },
    { ...record, plan: { ...PLAN, checks: [] } },
    { ...record, plan: { ...PLAN, slot: { ...PLAN.slot, startsAt: "arbitrary" } } },
    { ...record, requestedChecks: 0 },
    { ...record, completedChecks: 0 },
    { ...record, cleanup: "pending" },
    { ...record, sourceSha: "unknown" },
    { ...record, failedCheck: "authorization" },
    { ...record, termination: "made_up" },
  ])
    assert.throws(() => parseReplay(malformed));
});
