import {
  type CandidateProfileCommit,
  candidateProfileAfterCommitSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition } from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./paused-organizations";

export async function recordProfileCommits(fail = false) {
  const calls: CandidateProfileCommit[] = [];
  const prepared = new Map<string, object>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(candidateProfileAfterCommitSlot, [
      {
        id: "test-profile",
        prepare: async ({ request, personId, operation }) => {
          if (!request.bodyUsed) prepared.set(personId, operation);
          if (fail) throw new Error("prepare");
          return new Promise<void>(() => {});
        },
        run: async (fact) => {
          calls.push(fact);
          if (fail) throw new Error("run");
          return new Promise<void>(() => {});
        },
      },
    ]);
  });
  return { calls, prepared };
}
