import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import {
  reserveDiagnosis,
  mergeStarts,
  remainingDiagnosis,
  diagnosisDay,
  type DiagnosisCheckpoint,
} from "./testing/quality-diagnosis-checkpoint";
import type { Inventory } from "@matchwire/evals/quality-outcomes";
function inventory(id = 1): Inventory {
  const source = {
    repo: "matchwire/matchwire",
    branch: "main",
    workflow: "harness-tests.yml",
    runId: id,
    attempt: 1,
    sha: "a".repeat(40),
  };
  const digest = `sha256:${"b".repeat(64)}`;
  return {
    version: 1,
    source,
    jobs: [id],
    evidence: [{ id, digest, kind: "quality-evidence", source: { ...source, jobId: id } }],
    trials: [{ occurrence: randomUUID(), digest, artifactId: id, jobId: id }],
  };
}
const checkpoint = (starts: DiagnosisCheckpoint["starts"]): DiagnosisCheckpoint => ({
  version: 1,
  kind: "diagnosis",
  starts,
  selected: null,
  result: null,
  pending: [],
});
test("D2: three durable starts across dispatches and attempts; interruptions never refund a slot", () => {
  const now = Date.now(),
    starts: DiagnosisCheckpoint["starts"] = [];
  for (let id = 1; id <= 3; id++) starts.push(reserveDiagnosis(inventory(id), starts, true, now)!);
  expect(starts).toHaveLength(3);
  expect(reserveDiagnosis(inventory(4), starts, true, now)).toBeUndefined();
  expect(reserveDiagnosis(inventory(4), [], false, now)).toBeUndefined();
  const restored = mergeStarts([
    checkpoint(starts),
    checkpoint([{ ...starts[0]!, consumedMs: 700 }]),
  ]);
  expect(restored).toHaveLength(3);
  expect(restored[0]?.consumedMs).toBe(700);
  expect(reserveDiagnosis(inventory(4), restored, true, now)).toBeUndefined();
  expect(reserveDiagnosis(inventory(4), restored, true, now + 86400000)).toBeDefined();
});
test("D2: JST rollover never renews a interrupted candidate's 30 minutes", () => {
  const date = new Date();
  date.setUTCMonth(0, 1);
  date.setUTCHours(14, 59, 59, 0);
  const now = date.getTime();
  const i = inventory(),
    start = reserveDiagnosis(i, [], true, now)!;
  const afterRollover = now + 2000;
  expect(diagnosisDay(afterRollover)).not.toBe(start.day);
  expect(reserveDiagnosis(i, [start], false, afterRollover)).toEqual(start);
  expect(remainingDiagnosis(start, afterRollover)).toBe(1798000);
  expect(remainingDiagnosis({ ...start, consumedMs: 1799000 }, afterRollover)).toBe(1000);
  expect(reserveDiagnosis(i, [start], true, now + 1800001)).toBeUndefined();
  expect(() =>
    mergeStarts([
      checkpoint([start]),
      checkpoint([{ ...start, digest: `sha256:${"c".repeat(64)}` }]),
    ]),
  ).toThrow("start-conflict");
});
test("D2: the day's three starts renew at midnight in Asia/Tokyo, not at midnight UTC", () => {
  const taken = (now: number) => {
    const starts: DiagnosisCheckpoint["starts"] = [];
    for (let id = 1; id <= 3; id++)
      starts.push(reserveDiagnosis(inventory(id), starts, true, now)!);
    return starts;
  };
  const date = new Date();
  date.setUTCMonth(0, 1);
  date.setUTCHours(14, 59, 59, 0);
  const beforeTokyoMidnight = date.getTime(),
    spent = taken(beforeTokyoMidnight);
  expect(spent).toHaveLength(3);
  expect(reserveDiagnosis(inventory(4), spent, true, beforeTokyoMidnight)).toBeUndefined();
  const renewed = reserveDiagnosis(inventory(4), spent, true, beforeTokyoMidnight + 2000);
  expect(renewed?.day).toBe(diagnosisDay(beforeTokyoMidnight + 2000));
  expect(renewed?.day).not.toBe(spent[0]!.day);
  date.setUTCHours(23, 59, 59, 0);
  const beforeUtcMidnight = date.getTime(),
    held = taken(beforeUtcMidnight);
  expect(held).toHaveLength(3);
  expect(reserveDiagnosis(inventory(4), held, true, beforeUtcMidnight + 2000)).toBeUndefined();
});

test("multiple trials require explicit selection and retain independent consumption", () => {
  const first = inventory(),
    second = inventory(2),
    now = Date.now();
  const combined: Inventory = {
    ...first,
    jobs: [...first.jobs, ...second.jobs],
    evidence: [
      ...first.evidence,
      ...second.evidence.map((e) => ({ ...e, source: { ...first.source, jobId: 2 } })),
    ],
    trials: [...first.trials, ...second.trials],
  };
  expect(() => reserveDiagnosis(combined, [], true, now)).toThrow("daily-trial-selection");
  expect(() => reserveDiagnosis(combined, [], true, now, randomUUID())).toThrow(
    "daily-trial-selection",
  );
  const a = reserveDiagnosis(combined, [], true, now, first.trials[0]!.occurrence)!;
  const b = reserveDiagnosis(combined, [a], true, now, second.trials[0]!.occurrence)!;
  expect(a.identity).not.toBe(b.identity);
  expect(a.inventory).toBe(b.inventory);
  const restored = mergeStarts([checkpoint([a, b]), checkpoint([{ ...a, consumedMs: 1800000 }])]);
  expect(reserveDiagnosis(combined, restored, true, now, a.occurrence)).toBeUndefined();
  expect(reserveDiagnosis(combined, restored, false, now, b.occurrence)).toEqual(b);
});
