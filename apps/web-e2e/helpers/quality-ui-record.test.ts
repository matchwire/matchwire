import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import enInterestRoom from "../../web/app/locales/en/interestRoom.json" with { type: "json" };
import { UI_MANIFEST } from "./quality-ui-boundary.ts";
import {
  expectedUiBody,
  messageObserved,
  newVisibleMessage,
  observedUiSend,
  readUiRecord,
  type UiRecord,
} from "./quality-ui-record.ts";
import { judgeUiMessage, uiRecording } from "./quality-ui-runtime.ts";
import { UiPersistenceViolation } from "./quality-ui-session.ts";

// The screen labels the chat region with this key; the test reads it on its own.
const chatRegion = enInterestRoom.thread.messagesHeading;

const record = (): UiRecord => ({
  schemaVersion: "ui-1",
  sourceVersion: "candidate-ui-1",
  trialId: randomUUID(),
  sourceSha: "a".repeat(40),
  executionSha: "b".repeat(40),
  actor: "self",
  manifest: UI_MANIFEST,
  fixture: {
    version: "party-world-1",
    variant: "chat",
    seed: 7,
    clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
  },
  purpose: "Discuss my working conditions.",
  operations: [],
  capture: null,
  consumption: {
    responses: 0,
    actorCalls: 0,
    locatorCalls: 0,
    remainingMs: 1800000,
    usage: "unknown",
  },
  termination: "running",
  cleanup: "pending",
});
const first = (r: UiRecord) => {
  const value = r.operations[0];
  assert.ok(value);
  return value;
};
const typed = (): UiRecord["operations"][number] => ({
  sequence: 1,
  action: {
    tool: "browser_type",
    args: { text: "  Two days\r\nplease.  " },
    target: [{ by: "role", role: "textbox", name: "Reply" }],
  },
  state: "observed",
  replayable: true,
  observation: { path: "/conversations/{thread}", status: "acknowledged" },
});
test("UI records preserve input and distinguish uncertainty from a replayable observation", () => {
  const input = record();
  input.operations.push(typed());
  assert.deepEqual(readUiRecord(input), input);
  assert.equal(expectedUiBody(input), "Two days\nplease.");
  for (const mutate of [
    (r: UiRecord) => {
      first(r).sequence = 2;
    },
    (r: UiRecord) => {
      first(r).action.args.submit = true;
    },
    (r: UiRecord) => {
      first(r).action.args.text = "Bearer synthetic-credential";
    },
    (r: UiRecord) => {
      first(r).observation = { path: "/api/auth/get-session", status: "acknowledged" };
    },
    (r: UiRecord) => {
      first(r).state = "sent";
    },
    (r: UiRecord) => {
      first(r).replayable = false;
      r.operations.push({ ...typed(), sequence: 2 });
    },
    (r: UiRecord) => {
      r.termination = "completed";
      r.cleanup = "passed";
    },
    (r: UiRecord) => {
      r.consumption.actorCalls = 100;
      r.consumption.locatorCalls = 1;
    },
  ]) {
    const changed = structuredClone(input);
    mutate(changed);
    assert.throws(() => readUiRecord(changed));
  }
  for (const state of ["prepared", "sent"] as const) {
    const uncertain = record();
    uncertain.operations.push({ ...typed(), state, replayable: false, observation: null });
    assert.equal(readUiRecord(uncertain).operations[0]?.state, state);
  }
  assert.throws(() => readUiRecord({ ...input, extra: true }));
  assert.throws(() => readUiRecord({ ...input, schemaVersion: "2" }));
  assert.throws(() => readUiRecord(input, ["Two days"]));
});
test("a capture requires the same visible own message row under the chat region the English screen names", () => {
  type Node = { role: string; name: string; text: string; children: Node[] };
  const row = (role: string, name: string, text = "", children: Node[] = []): Node => ({
    role,
    name,
    text,
    children,
  });
  const observation = {
    path: "/conversations/{thread}",
    screen: [
      row("region", chatRegion, "", [
        row("listitem", "", "", [row("generic", "", "You"), row("paragraph", "", "Two days")]),
      ]),
    ],
  };
  assert.equal(messageObserved(observation, "Two days"), true);
  assert.equal(messageObserved(observation, "Other terms"), false);
  const elsewhere = structuredClone(observation);
  assert.ok(elsewhere.screen[0]);
  elsewhere.screen[0].name = "Other region";
  assert.equal(messageObserved(elsewhere, "Two days"), false);
  const source = record();
  const snapshot: UiRecord["operations"][number] = {
    sequence: 1,
    action: { tool: "browser_snapshot", args: {} },
    state: "observed",
    replayable: true,
    observation,
  };
  source.operations = [snapshot, { ...typed(), sequence: 2 }, { ...snapshot, sequence: 3 }];
  assert.equal(newVisibleMessage(source, "Two days"), false);
  const after = structuredClone(observation),
    own = after.screen[0]?.children[0];
  assert.ok(own && after.screen[0]);
  after.screen[0].children.push(structuredClone(own));
  source.operations[2] = { ...snapshot, sequence: 3, observation: after };
  assert.equal(newVisibleMessage(source, "Two days"), true);
  const item = observation.screen[0]?.children[0];
  assert.ok(item);
  item.role = "textbox";
  assert.equal(messageObserved(observation, "Two days"), false);
});

test("a send observed after an in-page skip still requires persistence verification", () => {
  const source = record();
  source.operations = [
    typed(),
    {
      sequence: 2,
      action: {
        tool: "browser_click",
        args: {},
        target: [{ by: "role", role: "button", name: "Send reply", exact: true }],
      },
      state: "observed",
      replayable: true,
      observation: { path: "/conversations/{thread}#main-content", status: "acknowledged" },
    },
    {
      sequence: 3,
      action: { tool: "browser_snapshot", args: {} },
      state: "observed",
      replayable: true,
      observation: { path: "/conversations/{thread}#main-content", screen: [] },
    },
  ];
  assert.equal(observedUiSend(readUiRecord(source)), true);
  source.operations[2]!.observation = { path: "/profile#main-content", screen: [] };
  assert.equal(observedUiSend(readUiRecord(source)), false);
});

test("UI record reader admits logical candidacy links and refuses forged entity paths", () => {
  const input = record();
  input.operations.push({
    sequence: 1,
    action: {
      tool: "browser_click",
      args: {},
      target: [{ by: "role", role: "link", name: "See details", exact: true }],
      entity: "/decisions?tab=slot&panel=slot:{candidacy}",
    },
    state: "observed",
    replayable: true,
    observation: { path: "/decisions?tab=slot&panel=slot:{candidacy}", status: "acknowledged" },
  });
  assert.deepEqual(readUiRecord(input), input);
  for (const entity of [
    "/",
    "/decisions/slot/foreign",
    "/decisions?panel=slot:{unknown}",
    "/decisions?panel=slot:{candidacy}&panel=slot:{candidacy}",
    "//foreign.invalid/{candidacy}",
    "/search/{job}?from=decide&d=slot/foreign",
  ])
    assert.throws(() =>
      readUiRecord({
        ...input,
        operations: [{ ...first(input), action: { ...first(input).action, entity } }],
      }),
    );
});

test("the message check of a finished exploration names its closed outcome, and only a judged send completes", async () => {
  const root = mkdtempSync(join(tmpdir(), "ui-capture-"));
  type Node = { role: string; name: string; text: string; children: Node[] };
  const screen = (rows: number): Node[] => [
    {
      role: "region",
      name: chatRegion,
      text: "",
      children: Array.from({ length: rows }, () => ({
        role: "listitem",
        name: "",
        text: "",
        children: [
          { role: "generic", name: "", text: "You", children: [] },
          { role: "paragraph", name: "", text: "Two days please.", children: [] },
        ],
      })),
    },
  ];
  const snapshot = (sequence: number, rows: number): UiRecord["operations"][number] => ({
    sequence,
    action: { tool: "browser_snapshot", args: {} },
    state: "observed",
    replayable: true,
    observation: { path: "/conversations/{thread}", screen: screen(rows) },
  });
  const send: UiRecord["operations"][number] = {
    sequence: 3,
    action: {
      tool: "browser_click",
      args: {},
      target: [{ by: "role", role: "button", name: "Send reply", exact: true }],
    },
    state: "observed",
    replayable: true,
    observation: { path: "/conversations/{thread}", status: "acknowledged" },
  };
  const sent = (rows: number) => [
    snapshot(1, 0),
    { ...typed(), sequence: 2 },
    send,
    snapshot(4, rows),
  ];
  const saved = (body: string) => ({
    actor: "self" as const,
    thread: "conversation" as const,
    body,
    saved: 1 as const,
  });
  const refused = async (): Promise<ReturnType<typeof saved>> => {
    throw new UiPersistenceViolation("ui-message");
  };
  const cases = {
    "no-reply-typed": { operations: [snapshot(1, 0)], oracle: saved },
    "send-not-observed": {
      operations: [snapshot(1, 0), { ...typed(), sequence: 2 }, snapshot(3, 1)],
      oracle: saved,
    },
    "message-not-visible": { operations: sent(0), oracle: saved },
    "message-not-saved": { operations: sent(1), oracle: refused },
    "oracle-error": {
      operations: sent(1),
      oracle: async (): Promise<ReturnType<typeof saved>> => {
        throw new Error("database unavailable");
      },
    },
    // The oracle saved a message the screen never showed, so the record refuses it.
    "record-error": { operations: sent(1), oracle: async () => saved("Other terms") },
    passed: { operations: sent(1), oracle: saved },
  };
  const completes = ["passed", "message-not-visible", "message-not-saved"];
  try {
    for (const [name, { operations, oracle }] of Object.entries(cases)) {
      const source = record();
      source.operations = operations;
      source.consumption.actorCalls = operations.length;
      const store = mkdtempSync(join(root, name));
      const recorder = uiRecording(source, store, []);
      const outcome = await judgeUiMessage(
        { oracle: async (body) => oracle(body) },
        source,
        recorder.checkpoint,
      );
      assert.equal(outcome, name);
      const capture = name === "passed" ? saved("Two days\nplease.") : null;
      assert.deepEqual(source.capture, capture, name);
      // The closing checkpoint reads: a judged send completes, with or without its capture.
      source.cleanup = "passed";
      source.termination = completes.includes(name) ? "completed" : "incomplete";
      recorder.checkpoint();
      const written = JSON.parse(readFileSync(join(store, "ui-record.json"), "utf8"));
      assert.deepEqual([written.capture, written.termination], [capture, source.termination], name);
      // Without an observed send, no record completes without its capture.
      if (name === "no-reply-typed" || name === "send-not-observed")
        assert.throws(() => readUiRecord({ ...written, termination: "completed" }), name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
