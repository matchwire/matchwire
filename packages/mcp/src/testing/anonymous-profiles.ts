import {
  type AnonymousProfileReturn,
  anonymousProfileReturnSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./paused-organizations";

export async function recordProfileReturns() {
  const hook = oneAfterCommitHook<AnonymousProfileReturn>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(anonymousProfileReturnSlot, [hook]);
  });
  return hook.calls;
}
