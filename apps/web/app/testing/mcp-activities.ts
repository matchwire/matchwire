import { editionMetadataSlot, type McpActivity, mcpActivitySlot } from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./paused-organizations";

export async function recordMcpActivities() {
  const hook = oneAfterCommitHook<McpActivity>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(mcpActivitySlot, [
      { ...hook, prepare: async () => new Promise<void>(() => {}) },
    ]);
  });
  return hook.calls;
}
