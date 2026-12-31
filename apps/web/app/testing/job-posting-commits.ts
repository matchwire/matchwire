import {
  editionMetadataSlot,
  type JobPostingCommit,
  jobPostingAfterCommitSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./paused-organizations";

/** Record the identity of the prepared request without keeping the request itself. */
export async function recordPostingCommits(
  check?: (request: Request, personId: string, organizationId: string) => void,
) {
  const hook = oneAfterCommitHook<JobPostingCommit>();
  const prepared = new Map<string, object>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(jobPostingAfterCommitSlot, [
      {
        ...hook,
        prepare: async ({ personId, organizationId, operation, request }) => {
          check?.(request, personId, organizationId);
          prepared.set(personId, operation);
          return new Promise<void>(() => {});
        },
      },
    ]);
  });
  return { calls: hook.calls, prepared };
}
