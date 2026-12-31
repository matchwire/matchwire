import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { newQualityRecord } from "../../backend/src/testing/quality-record.ts";
import { readMixedRecord } from "./quality-mixed-record.ts";
import { CHAT_REGION_NAME, newUiRecord, readUiRecord } from "./quality-ui-record.ts";

const sourceSha = "a".repeat(40),
  fixture = () => ({
    version: "party-world-1" as const,
    variant: "chat" as const,
    seed: 7,
    clock: { kind: "relative" as const, anchor: new Date().toISOString(), offsetMs: 0 as const },
  });
function uiSource() {
  const record = newUiRecord({
    trialId: randomUUID(),
    sourceSha,
    executionSha: sourceSha,
    purpose: "Discuss my office days.",
    fixture: fixture(),
  });
  record.operations = [
    {
      sequence: 1,
      action: {
        tool: "browser_type",
        args: { text: "Two days" },
        target: [{ by: "role", role: "textbox", name: "Reply" }],
      },
      state: "observed",
      replayable: true,
      observation: { path: "/conversations/{thread}", status: "acknowledged" },
    },
    {
      sequence: 2,
      action: { tool: "browser_snapshot", args: {} },
      state: "observed",
      replayable: true,
      observation: {
        path: "/conversations/{thread}",
        screen: [
          {
            role: "region",
            name: CHAT_REGION_NAME,
            text: "",
            children: [
              {
                role: "listitem",
                name: "",
                text: "",
                children: [
                  { role: "text", name: "You", text: "", children: [] },
                  { role: "text", name: "Two days", text: "", children: [] },
                ],
              },
            ],
          },
        ],
      },
    },
  ];
  record.capture = { actor: "self", thread: "conversation", body: "Two days", saved: 1 };
  record.consumption.actorCalls = 2;
  record.cleanup = "passed";
  record.termination = "completed";
  return readUiRecord(record);
}
function mixedSource() {
  const world = fixture();
  const mcp = newQualityRecord({
    sourceSha,
    executionSha: sourceSha,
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
  mcp.termination = "completed";
  const trialId = randomUUID();
  const ui = newUiRecord({
    trialId,
    sourceSha,
    executionSha: sourceSha,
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
  return readMixedRecord({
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
  });
}

type Case = {
  /** What the child calls. */
  run: "mixed" | "ui" | "open";
  /** The session open: rejecting one of two ways, or the real function. */
  open: "ordinary" | "dedicated" | "real";
  /**
   * The world: closing cleanly, failing its close, or never started — released
   * (an ordinary rejection) or not (its own cleanup failure).
   */
  world: "clean" | "throws" | "unstarted" | "unreleased";
};
const cases: Record<string, Case> = {
  mixedOrdinary: { run: "mixed", open: "ordinary", world: "clean" },
  mixedDedicated: { run: "mixed", open: "dedicated", world: "clean" },
  mixedWorld: { run: "mixed", open: "ordinary", world: "throws" },
  uiOrdinary: { run: "ui", open: "ordinary", world: "clean" },
  uiDedicated: { run: "ui", open: "dedicated", world: "clean" },
  uiUnstarted: { run: "ui", open: "real", world: "unstarted" },
  uiUnreleased: { run: "ui", open: "real", world: "unreleased" },
  openClean: { run: "open", open: "real", world: "clean" },
  openUnclean: { run: "open", open: "real", world: "throws" },
  openUnstarted: { run: "open", open: "real", world: "unstarted" },
  openUnreleased: { run: "open", open: "real", world: "unreleased" },
};

test("a session that never opened is a replay that did not run; only an unclean close is a cleanup failure", () => {
  const root = mkdtempSync(join(tmpdir(), "replay-session-"));
  const url = (path: string) => new URL(path, import.meta.url).href;
  try {
    const hook = join(root, "hook.mts"),
      entry = join(root, "entry.mts");
    writeFileSync(join(root, "mixed.json"), JSON.stringify(mixedSource()));
    writeFileSync(join(root, "ui.json"), JSON.stringify(uiSource()));
    writeFileSync(join(root, "cases.json"), JSON.stringify(cases));
    // The party world and the session open are the two seams. The world counts
    // its closes and can fail one, or never starts; under the real open it is a
    // world the open refuses, so the open fails right after acquiring it. The
    // open either rejects the way the case names or is the real function.
    writeFileSync(
      hook,
      `
      import { registerHooks } from "node:module";
      registerHooks({ load(url, context, next) {
        if (url.endsWith("/testing/quality-party-world.ts")) return {
          format: "module", shortCircuit: true, source: \`
            import { QualityCleanupFailure } from "${url("../../backend/src/testing/quality-resources.ts")}";
            export const createPartyWorld = async (options) => {
              const fault = globalThis.fault;
              if (fault.world === "unstarted" || fault.world === "unreleased") {
                fault.thrown = fault.world === "unreleased"
                  ? new QualityCleanupFailure("private-synthetic-exception")
                  : new Error("private-synthetic-exception");
                throw fault.thrown;
              }
              return {
                metadata: {
                  fixtureVersion: "party-world-1",
                  variant: fault.open === "real" ? "refused" : "chat",
                  seed: options.seed, sourceSha: options.sourceSha, executionSha: options.executionSha,
                  clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
                },
                close: async () => {
                  fault.closes++;
                  if (fault.world === "throws") throw new Error("private-synthetic-exception");
                },
              };
            };
          \`
        };
        if (url.endsWith("/helpers/quality-ui-session.ts")) return {
          format: "module", shortCircuit: true, source: \`
            import * as actual from "\${url}?actual";
            import { QualityCleanupFailure } from "${url("../../backend/src/testing/quality-resources.ts")}";
            export const UiPersistenceViolation = actual.UiPersistenceViolation;
            export async function openUiSession(options) {
              if (globalThis.fault.open === "real") return actual.openUiSession(options);
              throw globalThis.fault.open === "dedicated"
                ? new QualityCleanupFailure("private-synthetic-exception")
                : new Error("private-synthetic-exception");
            }
          \`
        };
        return next(url, context);
      }});
    `,
    );
    writeFileSync(
      entry,
      `
      import { AssertionError } from "node:assert";
      import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { replayMixedTrial } from "${url("./quality-mixed-run.ts")}";
      import { replayUiTrial } from "${url("./quality-ui-run.ts")}";
      import { openUiSession } from "${url("./quality-ui-session.ts")}";
      import { QualityCleanupFailure } from "${url("../../backend/src/testing/quality-resources.ts")}";
      import { readEvidence, summarizeReplay } from "${url("../../backend/src/testing/quality-admission.ts")}";
      const root = process.env.ROOT, sha = "b".repeat(40);
      const load = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
      const report = {};
      for (const [name, fault] of Object.entries(load("cases.json"))) {
        globalThis.fault = { ...fault, closes: 0 };
        const store = join(root, name);
        mkdirSync(store);
        const options = {
          executionSha: sha, temporary: store, store,
          deadline: Date.now() + 60000, signal: new AbortController().signal,
        };
        if (fault.run === "open") {
          const rejection = await openUiSession({
            ...options, seed: 7, sourceSha: "${sourceSha}", beforeCall: () => {},
          }).then(() => null, (error) => error);
          report[name] = {
            dedicated: rejection instanceof QualityCleanupFailure,
            // The error the open met: its own refusal of the world, or the world's rejection.
            original: rejection instanceof AssertionError || rejection === globalThis.fault.thrown,
            closes: globalThis.fault.closes,
          };
          continue;
        }
        const source = load(fault.run + ".json");
        // The worker's own forwarding: a mixed replay is its record and that record's cleanup.
        const result = fault.run === "mixed"
          ? await replayMixedTrial(source, options).then((value) => {
              const record = readEvidence(value);
              return { record, cleanup: record.cleanup };
            })
          : await replayUiTrial(source, { ...options, sourceSha: source.sourceSha, trialId: source.trialId, seed: source.fixture.seed });
        report[name] = {
          result,
          summary: summarizeReplay(source, result, sha),
          closes: globalThis.fault.closes,
          saved: load(join(name, fault.run === "mixed" ? "mixed-replay.json" : "ui-replay.json")),
        };
      }
      writeFileSync(join(root, "report.json"), JSON.stringify(report));
    `,
    );
    const child = spawnSync(
      process.execPath,
      ["--import", createRequire(import.meta.url).resolve("tsx"), "--import", hook, entry],
      { encoding: "utf8", timeout: 120_000, env: { ...process.env, ROOT: root } },
    );
    assert.equal(child.status, 0, child.stderr);
    const text = readFileSync(join(root, "report.json"), "utf8");
    assert.doesNotMatch(text, /private-synthetic-exception/);
    const report = JSON.parse(text);
    assert.deepEqual(Object.keys(report), Object.keys(cases));
    // Whatever the replays left anywhere under the owned root, as a file's
    // name or its content, carries no error text; the two files that plant
    // the text are this test's own.
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (["hook.mts", "entry.mts"].includes(file)) continue;
      assert.doesNotMatch(file, /private-synthetic-exception/);
      const path = join(root, file);
      if (statSync(path).isFile())
        assert.doesNotMatch(readFileSync(path, "utf8"), /private-synthetic-exception/, file);
    }

    for (const name of ["mixedOrdinary", "mixedDedicated", "mixedWorld"]) {
      const { result, summary, closes, saved } = report[name];
      const clean = name === "mixedOrdinary";
      assert.equal(result.cleanup, clean ? "passed" : "failed", name);
      assert.equal(result.record.cleanup, result.cleanup, name);
      assert.equal(result.record.termination, "incomplete", name);
      assert.deepEqual(
        [result.record.mcp.operations, result.record.ui.operations, result.record.order],
        [[], [], []],
        name,
      );
      assert.equal(closes, 1, name);
      assert.equal(summary.status, clean ? "untested" : "cleanup_pending", name);
      assert.equal(summary.completedChecks, 0, name);
      assert.deepEqual(saved, result.record, name);
    }

    for (const name of ["uiOrdinary", "uiDedicated", "uiUnstarted", "uiUnreleased"]) {
      const { result, summary, saved } = report[name];
      const clean = name === "uiOrdinary" || name === "uiUnstarted";
      assert.equal(result.cleanup, clean ? "passed" : "failed", name);
      assert.equal(result.record.cleanup, result.cleanup, name);
      assert.equal(result.status, clean ? "incomplete" : "cleanup_failed", name);
      assert.equal(result.record.termination, "incomplete", name);
      assert.deepEqual(result.record.operations, [], name);
      assert.deepEqual(result.checks, [], name);
      assert.equal(result.replayedOperations, 0, name);
      assert.equal(summary.status, clean ? "untested" : "cleanup_pending", name);
      assert.equal(summary.completedChecks, 0, name);
      assert.deepEqual(saved, result, name);
    }

    assert.deepEqual(report.openClean, { dedicated: false, original: true, closes: 1 });
    assert.deepEqual(report.openUnclean, { dedicated: true, original: false, closes: 1 });
    assert.deepEqual(report.openUnstarted, { dedicated: false, original: true, closes: 0 });
    assert.deepEqual(report.openUnreleased, { dedicated: true, original: true, closes: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the replay entrances refuse exactly the originals the judgement names: before a world for the surface families, unmeasured for MCP", () => {
  const root = mkdtempSync(join(tmpdir(), "replay-entrance-"));
  const url = (path: string) => new URL(path, import.meta.url).href;
  try {
    const hook = join(root, "hook.mts"),
      entry = join(root, "entry.mts");
    // The party world is the seam: it counts what the entrance let through and
    // then fails, so an admitted replay ends without a real world.
    writeFileSync(
      hook,
      `
      import { registerHooks } from "node:module";
      registerHooks({ load(url, context, next) {
        if (url.endsWith("/testing/quality-party-world.ts")) return {
          format: "module", shortCircuit: true, source: \`
            export const createPartyWorld = async () => {
              globalThis.worlds++;
              throw new Error("no-world");
            };
          \`
        };
        return next(url, context);
      }});
    `,
    );
    writeFileSync(
      entry,
      `
      import { AssertionError } from "node:assert";
      import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { replayMixedTrial } from "${url("./quality-mixed-run.ts")}";
      import { replayUiTrial } from "${url("./quality-ui-run.ts")}";
      import { unreplayableReason } from "${url("../../backend/src/testing/quality-admission.ts")}";
      import { replayQualityRecord } from "${url("../../backend/src/testing/quality-record-runtime.ts")}";
      import { mcpBase, mcpOriginal, mixedOriginal, uiOriginal } from "${url("../../backend/src/testing/quality-replayability-fixture.ts")}";
      const root = process.env.ROOT, sha = "${sourceSha}";
      const report = {};
      const surface = { mixed: mixedOriginal, ui: uiOriginal };
      for (const family of ["mixed", "ui"])
        for (const termination of ["completed", "incomplete", "budget_stop", "running"]) {
          const source = surface[family](sha, termination), name = family + ":" + termination;
          const store = join(root, name);
          mkdirSync(store);
          const options = {
            executionSha: sha, temporary: store, store,
            deadline: Date.now() + 60000, signal: new AbortController().signal,
          };
          globalThis.worlds = 0;
          const refused = await (family === "mixed"
            ? replayMixedTrial(source, options)
            : replayUiTrial(source, { ...options, sourceSha: sha, trialId: source.trialId, seed: source.fixture.seed })
          ).then(() => false, (error) => error instanceof AssertionError);
          report[name] = { reason: unreplayableReason(source) ?? null, refused, worlds: globalThis.worlds };
        }
      for (const [name, last, before] of [
        ["none", "none", 0], ["observed", "observed", 0], ["sent", "sent", 0],
        ["prepared", "prepared", 0], ["redacted", "redacted", 0], ["prefix", "sent", 1],
      ]) {
        const source = mcpOriginal(mcpBase(sha), last, "budget_stop", before);
        // A world whose calls all fail and are counted: a replay that performs an
        // operation is an environment error, one the entrance stops is unmeasured.
        let performed = 0;
        const replay = await replayQualityRecord(source, {
          executionSha: sha,
          createWorld: async () => ({
            owner: { refs: new Map(), secrets: () => [], database: { url: "no-database" } },
            listTools: async () => { performed++; throw new Error("no-world"); },
            close: async () => {},
          }),
        });
        report["mcp:" + name] = { reason: unreplayableReason(source) ?? null, termination: replay.termination, performed };
      }
      writeFileSync(join(root, "report.json"), JSON.stringify(report));
    `,
    );
    const child = spawnSync(
      process.execPath,
      ["--import", createRequire(import.meta.url).resolve("tsx"), "--import", hook, entry],
      { encoding: "utf8", timeout: 120_000, env: { ...process.env, ROOT: root } },
    );
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(readFileSync(join(root, "report.json"), "utf8"));
    for (const family of ["mixed", "ui"]) {
      // A completed original passes the entrance and reaches the world.
      assert.deepEqual(report[`${family}:completed`].reason, null);
      assert.equal(report[`${family}:completed`].refused, false, family);
      assert.equal(report[`${family}:completed`].worlds, 1, family);
      for (const termination of ["incomplete", "budget_stop", "running"])
        assert.deepEqual(
          report[`${family}:${termination}`],
          { reason: "discovery-incomplete", refused: true, worlds: 0 },
          `${family}:${termination}`,
        );
    }
    for (const last of ["sent", "prepared", "redacted"])
      assert.deepEqual(
        report[`mcp:${last}`],
        { reason: "operation-unobserved", termination: "unmeasured", performed: 0 },
        last,
      );
    assert.deepEqual(report["mcp:none"], {
      reason: null,
      termination: "completed",
      performed: 0,
    });
    assert.equal(report["mcp:observed"].reason, null);
    assert.equal(report["mcp:observed"].performed, 1);
    assert.notEqual(report["mcp:observed"].termination, "unmeasured");
    // Where the judgement is wider than the MCP entrance: the entrance performs the
    // observed operations before the unobserved one, and the judgement names the
    // original all the same, because that replay never reaches its end.
    assert.equal(report["mcp:prefix"].reason, "operation-unobserved");
    assert.equal(report["mcp:prefix"].performed, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a chat discovery whose message check fails completes with the violation, and its replay reports it", () => {
  const root = mkdtempSync(join(tmpdir(), "ui-violation-"));
  const url = (path: string) => new URL(path, import.meta.url).href;
  try {
    const hook = join(root, "hook.mts"),
      entry = join(root, "entry.mts");
    // The session, the relay and the actor turn are the seams. The actor types a
    // reply and, unless the case says otherwise, sends it; the screen after the
    // send shows as many own rows as the case says, and the oracle saves or refuses.
    writeFileSync(
      hook,
      `
      import { registerHooks } from "node:module";
      registerHooks({ load(url, context, next) {
        if (url.endsWith("/testing/quality-actor-relay.ts") && !url.includes("?actual")) return {
          format: "module", shortCircuit: true, source: \`
            export * from "\${url}?actual";
            export async function actorTransport(_actors, _tools, handler) {
              globalThis.relay = handler;
              return { connections: [{ id: "self", endpoint: "http://127.0.0.1:9/mcp" }], close: async () => {} };
            }
          \`
        };
        if (url.endsWith("/testing/quality-actor-process.ts") && !url.includes("?actual")) return {
          format: "module", shortCircuit: true, source: \`
            export * from "\${url}?actual";
            export async function runActorTurn() {
              await globalThis.relay("self", "browser_type", { target: "t1", text: "Two days" });
              if (globalThis.fault.send) await globalThis.relay("self", "browser_click", { target: "t2" });
              return { status: "success", initialized: true, usage: 0, outputBytes: 0, responseEvents: 0, responses: 1, internalTools: 0 };
            }
          \`
        };
        if (url.endsWith("/helpers/quality-ui-session.ts") && !url.includes("?actual")) return {
          format: "module", shortCircuit: true, source: \`
            import * as actual from "\${url}?actual";
            export const UiPersistenceViolation = actual.UiPersistenceViolation;
            const path = "/conversations/{thread}";
            const row = { role: "listitem", name: "", text: "", children: [
              { role: "generic", name: "", text: "You", children: [] },
              { role: "paragraph", name: "", text: "Two days", children: [] },
            ] };
            const actions = {
              browser_type: { tool: "browser_type", args: { text: "Two days" }, target: [{ by: "role", role: "textbox", name: "Reply" }] },
              browser_click: { tool: "browser_click", args: {}, target: [{ by: "role", role: "button", name: "Send reply", exact: true }] },
              browser_snapshot: { tool: "browser_snapshot", args: {} },
            };
            export async function openUiSession(options) {
              let sent = false;
              return {
                metadata: { fixtureVersion: "party-world-1", seed: options.seed ?? 7, clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 } },
                secrets: [], measurements: null,
                boundary: {
                  tools: [], phase: () => null,
                  prepare: async (name) => structuredClone(actions[name]),
                  execute: async (action) => {
                    options.beforeCall("actor");
                    if (action.tool === "browser_click") sent = true;
                    const observation = action.tool === "browser_snapshot"
                      ? { path, screen: [{ role: "region", name: "${CHAT_REGION_NAME}", text: "", children: sent ? Array.from({ length: globalThis.fault.rows }, () => row) : [] }] }
                      : { path, status: "acknowledged" };
                    return { observation, model: observation };
                  },
                  evidence: async () => { throw new Error("no-evidence"); },
                },
                oracle: async (body) => {
                  if (globalThis.fault.refuse) throw new UiPersistenceViolation("ui-message");
                  return { actor: "self", thread: "conversation", body, saved: 1 };
                },
                close: async () => true,
              };
            }
          \`
        };
        return next(url, context);
      }});
    `,
    );
    writeFileSync(
      entry,
      `
      import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { exploreUiTrial, replayUiTrial } from "${url("./quality-ui-run.ts")}";
      import { summarizeReplay, unreplayableReason } from "${url("../../backend/src/testing/quality-admission.ts")}";
      const root = process.env.ROOT, sha = "${sourceSha}";
      const cases = {
        notVisible: { send: true, rows: 0, refuse: false },
        notSaved: { send: true, rows: 1, refuse: true },
        unsent: { send: false, rows: 0, refuse: false },
        passed: { send: true, rows: 1, refuse: false },
      };
      const report = {};
      for (const [name, fault] of Object.entries(cases)) {
        globalThis.fault = fault;
        const store = join(root, name);
        mkdirSync(store);
        const options = {
          sourceSha: sha, executionSha: sha, trialId: crypto.randomUUID(), seed: 7,
          temporary: store, store, deadline: Date.now() + 60000, signal: new AbortController().signal,
        };
        const discovery = await exploreUiTrial({ ...options, command: "claude", oauth: "synthetic-oauth", model: "opus" });
        const saved = JSON.parse(readFileSync(join(store, "ui-report.json"), "utf8"));
        const entry = {
          status: discovery.report.status, capture: saved.capture,
          recordCapture: discovery.record.capture, images: existsSync(join(store, "ui-images.json")),
          reason: unreplayableReason(discovery.record) ?? null,
        };
        if (discovery.record.termination === "completed") {
          const replayStore = join(store, "replay");
          mkdirSync(replayStore);
          const replay = await replayUiTrial(discovery.record, { ...options, temporary: replayStore, store: replayStore });
          entry.replay = replay.status;
          entry.summary = summarizeReplay(discovery.record, replay, sha).status;
        }
        report[name] = entry;
      }
      writeFileSync(join(root, "report.json"), JSON.stringify(report));
    `,
    );
    const child = spawnSync(
      process.execPath,
      ["--import", createRequire(import.meta.url).resolve("tsx"), "--import", hook, entry],
      { encoding: "utf8", timeout: 120_000, env: { ...process.env, ROOT: root } },
    );
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(readFileSync(join(root, "report.json"), "utf8"));
    const violation = { status: "completed", recordCapture: null, images: true, reason: null };
    assert.deepEqual(report.notVisible, {
      ...violation,
      capture: "message-not-visible",
      replay: "violation",
      summary: "violation",
    });
    assert.deepEqual(report.notSaved, {
      ...violation,
      capture: "message-not-saved",
      replay: "violation",
      summary: "violation",
    });
    // An unobserved send says nothing about the product and stays out of replay.
    assert.deepEqual(report.unsent, {
      status: "incomplete",
      capture: "send-not-observed",
      recordCapture: null,
      images: false,
      reason: "discovery-incomplete",
    });
    assert.equal(report.passed.status, "completed");
    assert.equal(report.passed.capture, "passed");
    assert.equal(report.passed.recordCapture?.body, "Two days");
    assert.equal(report.passed.summary, "passed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
