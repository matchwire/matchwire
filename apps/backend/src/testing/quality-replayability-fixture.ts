// Originals on both sides of the replayability line, one set for every test that
// reads it: the judgement's table, the owner's entrance, the replay entrances
// themselves and the prepare CLI. Each record passes its family's strict reader.
import { randomUUID } from "node:crypto";
import { readMixedRecord, type MixedRecord } from "./quality-mixed-record";
import { newQualityRecord, readQualityRecord, type QualityRecord } from "./quality-record";
import { CHAT_REGION_NAME, newUiRecord, readUiRecord, type UiRecord } from "./quality-ui-record";

type Operation = QualityRecord["operations"][number];
const observed: Operation = {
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
};
/** An MCP operation, by what the discovery left of it. */
export const lastOperation = {
  observed,
  sent: { ...observed, state: "sent", observation: null },
  prepared: { ...observed, state: "prepared", observation: null },
  redacted: { ...observed, replayable: false, missing: "redacted" },
} as const satisfies Record<string, Operation>;

const world = (anchor: string) => ({
  version: "party-world-1" as const,
  variant: "chat" as const,
  seed: 7,
  clock: { kind: "relative" as const, anchor, offsetMs: 0 as const },
});

/** An MCP original ending in `last` after `before` observed operations, or holding none. */
export function mcpOriginal(
  base: QualityRecord,
  last: keyof typeof lastOperation | "none",
  termination: QualityRecord["termination"],
  before = 0,
): QualityRecord {
  const record = structuredClone(base);
  record.operations =
    last === "none" ? [] : [...Array.from({ length: before }, () => observed), lastOperation[last]];
  record.termination = termination;
  return readQualityRecord(record);
}

export function mcpBase(sha: string, anchor = new Date().toISOString()): QualityRecord {
  return newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: world(anchor),
    run: { id: "synthetic", job: "actor", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "synthetic",
    untested: [],
  });
}

/** A UI original that saved its message; only a completed one claims the capture's check. */
export function uiOriginal(
  sha: string,
  termination: UiRecord["termination"],
  anchor = new Date().toISOString(),
): UiRecord {
  const record = newUiRecord({
    trialId: randomUUID(),
    sourceSha: sha,
    executionSha: sha,
    purpose: "Discuss work",
    fixture: world(anchor),
  });
  record.operations = [
    {
      sequence: 1,
      state: "observed",
      replayable: true,
      action: {
        tool: "browser_type",
        args: { text: "Hello" },
        target: [{ by: "role", role: "textbox", name: "Reply" }],
      },
      observation: { path: "/conversations/{thread}", status: "acknowledged" },
    },
    {
      sequence: 2,
      state: "observed",
      replayable: true,
      action: { tool: "browser_snapshot", args: {} },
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
                children: [{ role: "text", name: "You", text: "Hello", children: [] }],
              },
            ],
          },
        ],
      },
    },
  ];
  record.capture = { actor: "self", thread: "conversation", body: "Hello", saved: 1 };
  record.consumption.actorCalls = 2;
  record.termination = termination;
  record.cleanup = "passed";
  return readUiRecord(record);
}

/**
 * A chat original whose message check failed: the person typed and sent, the
 * screen after the send shows no own row, and the discovery completed without a capture.
 */
export function uiViolationOriginal(sha: string, anchor = new Date().toISOString()): UiRecord {
  const record = uiOriginal(sha, "running", anchor);
  const [typed, snapshot] = record.operations;
  if (!typed || !snapshot?.observation || !("screen" in snapshot.observation))
    throw new Error("ui-original-shape");
  record.operations = [
    typed,
    {
      sequence: 2,
      state: "observed",
      replayable: true,
      action: {
        tool: "browser_click",
        args: {},
        target: [{ by: "role", role: "button", name: "Send reply", exact: true }],
      },
      observation: { path: "/conversations/{thread}", status: "acknowledged" },
    },
    {
      ...snapshot,
      sequence: 3,
      observation: {
        ...snapshot.observation,
        screen: [{ role: "region", name: CHAT_REGION_NAME, text: "", children: [] }],
      },
    },
  ];
  record.capture = null;
  record.consumption.actorCalls = 3;
  record.termination = "completed";
  return readUiRecord(record);
}

/** A mixed original: one MCP read, then one UI snapshot, in that order. */
export function mixedOriginal(
  sha: string,
  termination: MixedRecord["termination"],
  anchor = new Date().toISOString(),
): MixedRecord {
  const mcp = mcpOriginal(
    { ...mcpBase(sha, anchor), run: { id: "synthetic", job: "mixed", attempt: 1 } },
    "observed",
    "completed",
  );
  const ui = newUiRecord({
    trialId: randomUUID(),
    sourceSha: sha,
    executionSha: sha,
    purpose: "Consider the proposed interview",
    fixture: world(anchor),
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
    trialId: ui.trialId,
    mcp,
    ui,
    order: [
      { surface: "mcp", index: 0 },
      { surface: "ui", index: 0 },
    ],
    termination,
    cleanup: "passed",
  });
}
