import {
  organizationRelationshipGateSlot,
  type AnonymousProfileReturn,
  anonymousProfileReturnSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import {
  oneRelationshipGate,
  loadInlineEdition,
  oneAfterCommitHook,
} from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./paused-organizations";

export async function recordProfileReturns(paused = false) {
  const hook = oneAfterCommitHook<AnonymousProfileReturn>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(anonymousProfileReturnSlot, [hook]);
    if (paused)
      registry.register(
        organizationRelationshipGateSlot,
        oneRelationshipGate(() => ({
          accepts: false,
          refusal: { reason: "paused", message: "paused" },
        })),
      );
  });
  return hook.calls;
}
