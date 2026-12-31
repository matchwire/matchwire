import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { uiDailySelection } from "./quality-ui-daily.ts";

test("daily UI consumes its distinct authenticated reservation and never the MCP trial", () => {
  const root = mkdtempSync(join(tmpdir(), "ui-daily-selection-"));
  const sha = "a".repeat(40),
    mcp = randomUUID(),
    ui = randomUUID();
  const path = join(root, "start.json");
  const source = {
    repo: "matchwire/matchwire",
    workflow: "harness-tests.yml",
    branch: "main",
    sha,
    runId: 1,
    attempt: 1,
    jobId: 2,
  };
  const start = {
    version: 2,
    start: true,
    day: new Date().toISOString().slice(0, 10),
    selection: "recently-changed",
    purpose: "proposal",
    reason: "producer-specific purpose rotation",
    trialId: mcp,
    limits: { responses: 30, toolCalls: 100, milliseconds: 1800000 },
    trials: [
      { producer: "mcp", trialId: mcp, purpose: "proposal" },
      { producer: "ui", trialId: ui, purpose: "interview" },
    ],
  };
  const catalog = {
    ...start,
    version: 3,
    reason: "one catalog purpose per producer",
    trials: [
      { ...start.trials[0], reason: "sole-purpose" },
      { ...start.trials[1], reason: "day-rotation" },
    ],
  };
  const save = (value: unknown) =>
    writeFileSync(
      path,
      JSON.stringify({ version: 1, kind: "quality-checkpoint", source, payload: { start: value } }),
    );
  const env = {
    MW_DAILY_START: path,
    GITHUB_RUN_ID: "1",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_SHA: sha,
    GITHUB_JOB: "quality-daily-ui",
  };
  try {
    save(start);
    assert.deepEqual(uiDailySelection(env, sha), start.trials[1]);
    for (const invalid of [
      { ...env, GITHUB_RUN_ATTEMPT: "2" },
      { ...env, GITHUB_JOB: "quality-actor" },
      { ...env, GITHUB_RUN_ID: "2" },
      { ...env, GITHUB_SHA: "b".repeat(40) },
    ])
      assert.throws(() => uiDailySelection(invalid, sha));
    save(catalog);
    assert.deepEqual(uiDailySelection(env, sha), catalog.trials[1]);
    // The rule's reasons ride the UI row; the MCP row, with one daily purpose, keeps its own.
    for (const reason of ["unexplored", "changed-since-explored", "changes-unreadable"]) {
      const chosen = { ...catalog.trials[1], reason };
      save({ ...catalog, trials: [catalog.trials[0], chosen] });
      assert.deepEqual(uiDailySelection(env, sha), chosen);
    }
    for (const trials of [
      [{ ...catalog.trials[0], reason: "unexplored" }, catalog.trials[1]],
      [catalog.trials[0], { ...catalog.trials[1], reason: "sole-purpose" }],
      [catalog.trials[0], { ...catalog.trials[1], reason: "recently-changed" }],
    ]) {
      save({ ...catalog, trials });
      assert.throws(() => uiDailySelection(env, sha));
    }
    for (const invalid of [
      { ...catalog, trials: [catalog.trials[1], catalog.trials[0]] },
      { ...catalog, trials: [catalog.trials[0], { ...catalog.trials[1], purpose: "proposal" }] },
      { ...catalog, trials: [catalog.trials[0], start.trials[1]] },
      { ...start, start: false },
      { ...start, limits: { ...start.limits, responses: 31 } },
      { ...start, trials: [start.trials[0], { ...start.trials[1], trialId: mcp }] },
    ]) {
      save(invalid);
      assert.throws(() => uiDailySelection(env, sha));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
