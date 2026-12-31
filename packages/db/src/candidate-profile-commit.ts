import {
  type CandidateProfileCommit,
  candidateProfileAfterCommitSlot,
  hasExtension,
  runAfterCommitHooks,
} from "@matchwire/edition";
import {
  type CandidateProfile,
  candidateProfileMatchReadiness,
  deriveCandidateAgentRunState,
} from "@matchwire/schema";
import type { AnyDb } from "./transaction";

export type ProfileOrigin =
  | { source: "ui" | "import"; operation: object }
  | { source: "mcp"; operation: object | null };

function state(profile: CandidateProfile, onboardedAt: Date | null) {
  const hasProfileMaterial = candidateProfileMatchReadiness(profile).ready;
  const { running } = deriveCandidateAgentRunState({
    mobility: profile.mobility ?? null,
    sideJobDesire: profile.sideJobDesire ?? null,
    hasDesiredLocations: (profile.desiredLocations?.length ?? 0) > 0,
    hasProfileMaterial,
    onboardedAt,
  });
  return { hasProfileMaterial, running };
}

/** Owned by one outer writer. A transaction widened to AnyDb still commits only a savepoint. */
export function beginProfileCommit(db: AnyDb, origin?: ProfileOrigin) {
  if (!origin || "rollback" in db || !hasExtension(candidateProfileAfterCommitSlot)) return;
  let fact: CandidateProfileCommit | undefined;
  return {
    record(
      stamp: Pick<CandidateProfileCommit, "personId" | "version" | "versionId" | "writtenAt">,
      profile: CandidateProfile,
      onboardedAt: Date | null,
      previous?: CandidateProfile,
    ) {
      const onboardingCompleted = previous === undefined;
      const before = state(previous ?? profile, onboardingCompleted ? null : onboardedAt);
      const after = state(profile, onboardedAt);
      const materialAdded = !before.hasProfileMaterial && after.hasProfileMaterial;
      const matchingReady = !before.running && after.running;
      if (!materialAdded && !matchingReady && !onboardingCompleted) return;
      fact = {
        ...stamp,
        source: origin.source,
        operation: origin.operation,
        materialAdded,
        matchingReady,
        onboardingCompleted,
      };
    },
    announce() {
      if (!fact) return;
      void runAfterCommitHooks(candidateProfileAfterCommitSlot, Object.freeze(fact), () => {
        console.error("Candidate profile after-commit hook failed");
      });
    },
  };
}
