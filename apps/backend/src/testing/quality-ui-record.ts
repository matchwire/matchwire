import assert from "node:assert/strict";
import { z } from "zod";
import interestRoom from "../../../web/app/locales/en/interestRoom.json" with { type: "json" };
import { assertQualityRecordSafety } from "./quality-record";

import {
  locatorSchema,
  UI_MANIFEST,
  validateUiAction,
  uiDocumentPath,
} from "./quality-ui-contract";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const actionSchema = z.strictObject({
  tool: z.enum([
    "browser_snapshot",
    "browser_navigate",
    "browser_navigate_back",
    "browser_click",
    "browser_type",
    "browser_press_key",
    "browser_wait_for",
  ]),
  args: z.record(z.string().max(80), z.unknown()),
  target: locatorSchema.optional(),
  entity: z.string().min(1).max(2000).optional(),
  refusal: z
    .strictObject({
      reason: z.literal("stale_target"),
      snapshot: z.number().int().min(1).max(100),
      index: z.number().int().nonnegative().safe(),
    })
    .optional(),
});
export type ViewNode = { role: string; name: string; text: string; children: ViewNode[] };
const viewNode: z.ZodType<ViewNode> = z.lazy(() =>
  z.strictObject({
    role: z.string().max(40),
    name: z.string().max(4000),
    text: z.string().max(16000),
    children: z.array(viewNode).max(1500),
  }),
);
export const observationSchema = z.union([
  z.strictObject({
    path: z.string().max(2000),
    status: z.literal("refused"),
    reason: z.literal("stale_target"),
    executed: z.literal(false),
  }),
  z.strictObject({ path: z.string().max(2000), status: z.literal("acknowledged") }),
  z.strictObject({ path: z.string().max(2000), screen: z.array(viewNode).max(1500) }),
]);
export type UiObservation = z.infer<typeof observationSchema>;
export const uiRecordSchema = z.strictObject({
  schemaVersion: z.literal("ui-1"),
  sourceVersion: z.literal("candidate-ui-1"),
  trialId: z.uuid(),
  sourceSha: sha,
  executionSha: sha,
  actor: z.literal("self"),
  manifest: z.literal(UI_MANIFEST),
  fixture: z.strictObject({
    version: z.literal("party-world-1"),
    variant: z.literal("chat"),
    seed: z.number().int().safe(),
    clock: z.strictObject({
      kind: z.literal("relative"),
      anchor: z.iso.datetime(),
      offsetMs: z.literal(0),
    }),
  }),
  purpose: z.string().min(1).max(4000),
  operations: z
    .array(
      z.strictObject({
        sequence: z.number().int().min(1).max(100),
        action: actionSchema,
        state: z.enum(["prepared", "sent", "observed"]),
        replayable: z.boolean(),
        observation: observationSchema.nullable(),
      }),
    )
    .max(100),
  capture: z
    .strictObject({
      actor: z.literal("self"),
      thread: z.literal("conversation"),
      body: z.string().min(1).max(4000),
      saved: z.literal(1),
    })
    .nullable(),
  consumption: z.strictObject({
    responses: z.number().int().min(0).max(31),
    actorCalls: z.number().int().min(0).max(100),
    locatorCalls: z.number().int().min(0).max(100),
    remainingMs: z.number().int().min(0).max(1_800_000),
    usage: z.union([z.number().nonnegative(), z.literal("unknown")]),
  }),
  termination: z.enum(["running", "completed", "incomplete", "budget_stop"]),
  cleanup: z.enum(["pending", "passed", "failed"]),
});
export type UiRecord = z.infer<typeof uiRecordSchema>;
export function newUiRecord(
  input: Pick<UiRecord, "trialId" | "sourceSha" | "executionSha" | "purpose"> & {
    fixture: unknown;
  },
): UiRecord {
  return uiRecordSchema.parse({
    ...input,
    schemaVersion: "ui-1",
    sourceVersion: "candidate-ui-1",
    actor: "self",
    manifest: UI_MANIFEST,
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
}
export function readUiRecord(input: unknown, secrets: readonly string[] = []): UiRecord {
  assertQualityRecordSafety(input, secrets);
  const record = uiRecordSchema.parse(input);
  assert.ok(record.consumption.actorCalls + record.consumption.locatorCalls <= 100);
  let unknown = false;
  for (const [index, operation] of record.operations.entries()) {
    assert.ok(!unknown);
    assert.equal(operation.sequence, index + 1);
    validateUiAction(operation.action);
    if (operation.action.refusal) {
      const snapshot = record.operations[operation.action.refusal.snapshot - 1];
      assert.ok(operation.action.refusal.snapshot < operation.sequence - 1);
      assert.ok(snapshot?.action.tool === "browser_snapshot" && snapshot.state === "observed");
      if (operation.observation)
        assert.ok("status" in operation.observation && operation.observation.status === "refused");
    } else if (operation.observation && "status" in operation.observation) {
      assert.notEqual(operation.observation.status, "refused");
    }
    if (operation.observation)
      validateUiAction({ tool: "browser_navigate", args: { url: operation.observation.path } });
    assert.equal(operation.state === "observed", operation.observation !== null);
    assert.ok(!operation.replayable || operation.state === "observed");
    unknown = operation.state !== "observed" || !operation.replayable;
  }
  if (record.capture) assert.ok(newVisibleMessage(record, record.capture.body));
  if (record.termination === "completed") {
    // Completed without a capture means the message check failed on an observed send.
    assert.ok(
      !unknown && (record.capture || observedUiSend(record)) && record.cleanup === "passed",
    );
    assert.equal(record.consumption.actorCalls, record.operations.length);
  }
  return record;
}
/** The accessible name of the chat region on `/conversations/:id`, as the English screen renders it. */
export const CHAT_REGION_NAME: string = interestRoom.thread.messagesHeading;
/** A saved message must be visible as the person's row, not merely as composer input. */
export function messageObserved(observation: UiObservation, body: string): boolean {
  return messageCount(observation, body) > 0;
}
function messageCount(observation: UiObservation, body: string): number {
  if (!("screen" in observation)) return 0;
  const strings = (node: ViewNode): string[] => [
    node.name,
    node.text,
    ...node.children.flatMap(strings),
  ];
  const walk = (nodes: ViewNode[], conversation: boolean): number =>
    nodes.reduce((count, node) => {
      const ownConversation =
        conversation || (node.role === "region" && node.name === CHAT_REGION_NAME);
      if (ownConversation && node.role === "listitem") {
        const text = strings(node);
        if (
          text.some((s) => s.replace(/\s+/g, " ").trim() === body.replace(/\s+/g, " ").trim()) &&
          text.some((s) => s === "You" || s.startsWith("You "))
        )
          return count + 1;
      }
      return count + walk(node.children, ownConversation);
    }, 0);
  return walk(observation.screen, false);
}
export function newVisibleMessage(
  record: UiRecord,
  body: string,
  observations = record.operations.map((op) => op.observation),
): boolean {
  let typed = -1;
  record.operations.forEach((op, index) => {
    if (op.action.tool === "browser_type" && op.action.target?.at(-1)?.name === "Reply")
      typed = index;
  });
  const maximum = (values: (UiObservation | null)[]) =>
    Math.max(0, ...values.map((value) => (value ? messageCount(value, body) : 0)));
  return (
    typed >= 0 &&
    maximum(observations.slice(typed + 1)) === maximum(observations.slice(0, typed)) + 1
  );
}
export function expectedUiBody(record: UiRecord): string | undefined {
  const typed = record.operations
    .filter(
      (op) =>
        op.state === "observed" &&
        op.action.tool === "browser_type" &&
        op.action.target?.at(-1)?.name === "Reply",
    )
    .at(-1);
  const text = typed?.action.args.text;
  return typeof text === "string" ? text.replaceAll("\r\n", "\n").trim() : undefined;
}

/** A draft or an unobserved send is not evidence that a product reply was lost. */
export function observedUiSend(record: UiRecord): boolean {
  let typed = -1;
  record.operations.forEach((op, index) => {
    if (op.action.tool === "browser_type" && op.action.target?.at(-1)?.name === "Reply")
      typed = index;
  });
  if (typed < 0 || record.operations[typed]?.state !== "observed") return false;
  const sent = record.operations.findIndex(
    (op, index) =>
      index > typed &&
      op.state === "observed" &&
      op.replayable &&
      op.action.tool === "browser_click" &&
      op.action.target?.at(-1)?.role === "button" &&
      op.action.target.at(-1)?.name === "Send reply",
  );
  return (
    sent > typed &&
    record.operations.some(
      (op, index) =>
        index > sent &&
        op.state === "observed" &&
        op.replayable &&
        op.action.tool === "browser_snapshot" &&
        op.observation !== null &&
        uiDocumentPath(op.observation.path) === "/conversations/{thread}" &&
        "screen" in op.observation,
    )
  );
}
