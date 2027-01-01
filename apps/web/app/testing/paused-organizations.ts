import {
  editionMetadataSlot,
  loadEdition,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneRelationshipGate,
  resetEditionState,
} from "@matchwire/edition/testing";

/**
 * A fake EE for the candidate-face tests (ADR-0133): the one question of the
 * organization relationship gate, answered per organization by the test's own
 * predicate — so a suite can stop ONE employer and watch the other stay. The
 * module registers its metadata and the gate and nothing else: this tier reads
 * the verdict alone, and the posture a real module takes when it has nothing
 * to refuse for is pinned on its own side. `asked` lists the organizations the
 * predicate was consulted about for the act of STARTING a relationship, in
 * call order — every question reaches it, and it is the core's per-request
 * memo (`newMatchingPauseMemo`) that asks once per organization, so a test can
 * pin how many times a request asked. A registered module that accepts
 * everyone is `loadPausedOrganizations(() => false)`. Suites restore the
 * community edition afterwards ({@link restoreCommunityEdition}), the per-file
 * posture of `edition-setup.ts`.
 */
export async function loadPausedOrganizations(
  isPaused: (organizationId: string) => boolean,
  stopped: readonly string[] = [],
): Promise<{ asked: string[] }> {
  const asked: string[] = [];
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(
      organizationRelationshipGateSlot,
      oneRelationshipGate(({ organizationId, action, jobId, includeJobRefusals }) => {
        if (action !== "start") return { accepts: true };
        asked.push(organizationId);
        const refusal = { reason: "test_ee_refusal", message: "test-ee refuses this one" };
        if (isPaused(organizationId) || (jobId !== undefined && stopped.includes(jobId))) {
          return { accepts: false, refusal };
        }
        return {
          accepts: true,
          ...(includeJobRefusals && { jobRefusals: new Map(stopped.map((id) => [id, refusal])) }),
        };
      }),
    );
  });
  return { asked };
}

/** Back to the decided community edition `edition-setup.ts` starts every file from. */
export async function restoreCommunityEdition(): Promise<void> {
  resetEditionState();
  await loadEdition({ env: {} });
}
