import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { recoverActorCheckpoint, saveActorCheckpoint } from "./testing/quality-actor-run";
import { newQualityRecord } from "./testing/quality-record";
const roots: string[] = [];

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178): the child
// is killed first, so a stalled CLI fails its assertion with stderr attached,
// and the test budget sits above it so vitest's bare timeout never fires first.
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

function outputEntry(line: string) {
  return [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)];
}

it.each(["legacy", "catalog"] as const)(
  "records a credential-free daily attempt from a %s reservation without starting a worker or exposing inherited secrets",
  (shape) => {
    const root = mkdtempSync(join(tmpdir(), "actor-unconfigured-test-"));
    roots.push(root);
    const start = join(root, "start.json"),
      output = join(root, "output");
    const legacy = {
      start: true,
      day: new Date().toISOString().slice(0, 10),
      selection: "recently-changed",
      purpose: "proposal",
      reason: "single eligible purpose",
      trialId: randomUUID(),
      limits: { responses: 30, toolCalls: 100, milliseconds: 1800000 },
    };
    // The catalog reservation is a weekly turn: the CLI reads the row its MCP trial names.
    const catalog = {
      ...legacy,
      version: 3,
      purpose: "post-interview",
      reason: "one catalog purpose per producer",
      trials: [
        {
          producer: "mcp",
          trialId: legacy.trialId,
          purpose: "post-interview",
          reason: "unexplored",
        },
        { producer: "ui", trialId: randomUUID(), purpose: "interview", reason: "day-rotation" },
      ],
    };
    writeFileSync(
      start,
      JSON.stringify({
        version: 1,
        kind: "quality-checkpoint",
        source: {
          repo: "matchwire/matchwire",
          branch: "main",
          workflow: "harness-tests.yml",
          runId: 7,
          attempt: 1,
          jobId: 10,
          sha: "a".repeat(40),
        },
        payload: { start: shape === "legacy" ? legacy : catalog },
      }),
    );
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        createRequire(import.meta.url).resolve("tsx"),
        fileURLToPath(new URL("./testing/quality-actor-cli.ts", import.meta.url)),
        "daily",
      ],
      {
        env: {
          PATH: process.env.PATH,
          TMPDIR: root,
          MW_DAILY_START: start,
          GITHUB_OUTPUT: output,
          GITHUB_RUN_ID: "7",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_SHA: "a".repeat(40),
          GITHUB_EVENT_NAME: "schedule",
          CLAUDE_CODE_OAUTH_TOKEN: "",
          ANTHROPIC_API_KEY: "not-forwarded",
        },
        encoding: "utf8",
        timeout: CLI_CHILD_TIMEOUT_MS,
      },
    );
    expect(child.status).toBe(1);
    const entries = Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => outputEntry(line)),
    );
    expect(JSON.parse(readFileSync(entries.summary!, "utf8"))).toEqual({
      status: "unconfigured",
      executed: false,
      selection: shape === "legacy" ? legacy : catalog,
    });
    expect(JSON.parse(readFileSync(entries.file!, "utf8")).payload).toMatchObject({
      status: "unconfigured",
      executed: false,
    });
    expect(child.stdout + readFileSync(entries.file!, "utf8")).not.toContain("not-forwarded");
  },
  CLI_TEST_TIMEOUT_MS,
);
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
it("recovers a safe sent checkpoint without promoting the unknown action or accepting another trial", () => {
  const root = mkdtempSync(join(tmpdir(), "actor-recovery-test-"));
  roots.push(root);
  const trialId = randomUUID(),
    sha = "a".repeat(40);
  const record = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-1",
      variant: "proposal",
      seed: 1974,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "actor-mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic interrupted conversation",
    untested: [],
  });
  record.operations.push({
    action: {
      actor: "C1",
      tool: "list_conversations",
      args: { personId: null },
      bindings: [{ path: ["personId"], ref: { name: "C1", kind: "actor" } }],
      captures: [],
      checks: [],
      expect: "success",
    },
    state: "sent",
    replayable: true,
    missing: "none",
    observation: null,
    checks: [],
  });
  const checkpoint = {
    version: 1,
    trialId,
    consumption: { starts: 1, responses: 1, toolCalls: 1, internalTools: 0, remainingMs: 100 },
    record,
  };
  saveActorCheckpoint(root, checkpoint);
  expect(recoverActorCheckpoint(root, trialId)).toEqual(checkpoint);
  expect(() => recoverActorCheckpoint(root, randomUUID())).toThrow("checkpoint_mismatch");
  saveActorCheckpoint(root, {
    ...checkpoint,
    consumption: { ...checkpoint.consumption, toolCalls: 101 },
  });
  expect(() => recoverActorCheckpoint(root, trialId)).toThrow();
});
