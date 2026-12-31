import assert from "node:assert/strict";
import { z } from "zod";
import { assertQualityRecordSafety, readQualityRecord, recordSchema } from "./quality-record";
import { readUiRecord, uiRecordSchema, expectedUiBody, observedUiSend } from "./quality-ui-record";

export const mixedRecordSchema = z.strictObject({
  schemaVersion: z.literal("mixed-1"),
  trialId: z.uuid(),
  mcp: recordSchema,
  ui: uiRecordSchema,
  order: z
    .array(
      z.strictObject({
        surface: z.enum(["mcp", "ui"]),
        index: z.number().int().min(0).max(99),
        message: z
          .strictObject({
            body: z.string().min(1).max(4000),
            status: z.enum(["passed", "violation", "untested"]),
          })
          .optional(),
        slot: z
          .strictObject({
            ref: z.string().min(1).max(80),
            status: z.enum(["passed", "violation", "untested"]),
          })
          .optional(),
        // Finds a pressed calendar block by its captured slot; it carries no check.
        locate: z.strictObject({ ref: z.string().min(1).max(80) }).optional(),
      }),
    )
    .max(100),
  termination: z.enum(["running", "completed", "incomplete", "budget_stop"]),
  cleanup: z.enum(["pending", "passed", "failed"]),
});
export type MixedRecord = z.infer<typeof mixedRecordSchema>;
/** The component readers stay strict; the envelope binds their one ordered execution. */
export function readMixedRecord(input: unknown, secrets: readonly string[] = []): MixedRecord {
  assertQualityRecordSafety(input, secrets);
  const record = mixedRecordSchema.parse(input);
  const mcp = readQualityRecord(record.mcp, secrets),
    ui = readUiRecord(record.ui, secrets);
  assert.equal(record.trialId, ui.trialId);
  assert.equal(mcp.sourceSha, ui.sourceSha);
  assert.equal(mcp.executionSha, ui.executionSha);
  assert.deepEqual(mcp.fixture, ui.fixture);
  assert.ok(mcp.operations.every((op) => op.action.actor === "S1"));
  assert.ok(mcp.manifests.every((manifest) => manifest.actor === "S1"));
  const next = { mcp: 0, ui: 0 };
  const slots = new Set<string>();
  let unknown = false;
  for (const entry of record.order) {
    assert.ok(!unknown);
    assert.equal(entry.index, next[entry.surface]++);
    const operation = record[entry.surface].operations[entry.index];
    assert.ok(operation);
    if (entry.surface === "mcp") {
      assert.ok(!entry.slot);
      assert.ok(!entry.locate);
      assert.ok(!entry.message);
      for (const capture of mcp.operations[entry.index]?.action.captures ?? [])
        if (capture.ref.kind === "slot") slots.add(capture.ref.name);
    } else if (entry.slot || entry.locate) {
      assert.ok(!(entry.slot && entry.locate));
      assert.ok(slots.has((entry.slot ?? entry.locate)?.ref ?? ""));
      assert.equal(operation.action.tool, "browser_click");
      assert.equal(ui.operations[entry.index]?.action.target?.at(-1)?.role, "button");
      assert.ok(!entry.slot || entry.slot.status === "untested" || operation.state === "observed");
    }
    if (entry.message) {
      assert.equal(entry.surface, "ui");
      assert.equal(entry.index, ui.operations.length - 1);
      assert.equal(entry.message.body, expectedUiBody(ui));
      assert.ok(entry.message.status === "untested" || observedUiSend(ui));
      assert.ok(entry.message.status === "untested" || operation.state === "observed");
    }
    unknown = operation.state !== "observed" || !operation.replayable;
  }
  assert.equal(next.mcp, mcp.operations.length);
  assert.equal(next.ui, ui.operations.length);
  if (record.termination === "completed") {
    assert.ok(!unknown && record.cleanup === "passed");
    assert.ok(next.mcp > 0 && next.ui > 0);
  }
  return record;
}
