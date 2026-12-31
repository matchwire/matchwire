import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { hash } from "./quality-artifacts";
import { finding } from "./quality-github-fixture";
import { roundtripWriterOriginal } from "./quality-writer-roundtrip-fixture";

test.each(["ui-1", "mixed-1"])(
  "the real adapter preserves opaque %s original bytes across lost responses",
  async (schemaVersion) => {
    const original = {
      schemaVersion,
      trialId: randomUUID(),
      sourceSha: "a".repeat(40),
      executionSha: "a".repeat(40),
      operations: [
        { sequence: 1, action: { tool: "browser_type", args: { text: "Synthetic message" } } },
        { sequence: 2, action: { tool: "browser_snapshot", args: {} } },
      ],
      ...(schemaVersion === "mixed-1"
        ? {
            order: [
              { surface: "mcp", index: 0 },
              { surface: "ui", index: 0 },
            ],
            mcp: { operations: [{ action: { tool: "get_conversation", args: {} } }] },
            ui: { capture: { body: "Synthetic message", saved: 1 } },
          }
        : { capture: { body: "Synthetic message", saved: 1 } }),
    };
    // The adapter treats originals as bytes; the caller owns strict family admission and real replay.
    const bytes = Buffer.from(JSON.stringify(original, null, 2));
    const f = { ...finding(), occurrence: original.trialId, originalDigest: hash(bytes) };
    expect(await roundtripWriterOriginal(bytes, f)).toEqual(bytes);
    await expect(roundtripWriterOriginal(Buffer.from("{}"), f)).rejects.toThrow();
  },
);
