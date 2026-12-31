import type { CandidateProfile } from "./candidate";

/**
 * Keep the eligibility check identical in onboarding, the agent and both matching
 * directions. A single work or education entry suffices. Skills alone cannot qualify.
 * Use {@link CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS} for SQL as well. Keep the
 * profile and home copy in sync with that list (ADR-0151).
 */

/**
 * The structured sections whose presence makes a profile matchable — a
 * closed id vocabulary in this list's own locked order (the same locked-list
 * style as `JOB_POSTING_PUBLISH_ITEM_IDS`; the profile editor's section
 * render order is `ENTRY_SECTIONS_ORDER`, a different, wider list — this one
 * only orders `presentSections`). Adding a section later is additive but
 * NOT free: `onboarding:profileFooter.skipNote` and `home:candidate.noMaterialNote`
 * (4 locales each) enumerate these two sections by hand and are pinned to this
 * list's identity in the test file. The ready page omits this list (D-108).
 * Renaming is not additive. `satisfies` pins every id to a real
 * {@link CandidateProfile} key, so a schema rename breaks `pnpm typecheck`
 * here rather than silently emptying the gate.
 */
export const CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS = [
  "work",
  "education",
] as const satisfies readonly (keyof CandidateProfile)[];

export type CandidateProfileStructuredSectionId =
  (typeof CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS)[number];

// Compile-time drift lock (the job-publish-readiness style): every listed id
// must name an OPTIONAL ARRAY section of the canonical profile — a section
// changing shape (or an id pointing at a non-array field like `mobility`)
// fails `pnpm typecheck` instead of failing open at runtime.
type _EveryIdIsAnArraySection = CandidateProfile[CandidateProfileStructuredSectionId] extends
  | readonly unknown[]
  | undefined
  ? true
  : never;
const _sectionShapeDriftLock: _EveryIdIsAnArraySection = true;
void _sectionShapeDriftLock;

export interface CandidateProfileMatchReadiness {
  /** True ⇔ at least one of the two material sections (work / education) has an entry. */
  ready: boolean;
  /** The structured sections that currently have entries, in the locked vocabulary order. */
  presentSections: CandidateProfileStructuredSectionId[];
}

/**
 * Evaluate the match-readiness gate for a canonical profile. The caller is
 * expected to pass a PARSED {@link CandidateProfile} (this function never
 * validates); `ready` ⇔ the work-history or the education section carries an
 * entry. Entry COMPLETENESS is out of scope by design — a work entry with
 * only a start date still counts (the save-contract unit owns period rules;
 * this gate is existence-based).
 */
export function candidateProfileMatchReadiness(
  profile: CandidateProfile,
): CandidateProfileMatchReadiness {
  const presentSections = CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS.filter(
    (section) => (profile[section] ?? []).length > 0,
  );
  return { ready: presentSections.length > 0, presentSections };
}
