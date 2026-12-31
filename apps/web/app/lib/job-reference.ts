import type { JobPosting } from "@matchwire/schema";

/**
 * The parallel-reference read's shared shape: what
 * `/jobs/:jobId/reference` serves and the reference SlideOver renders. Lives
 * here (not in the route, not in the component) so the loader and the panel
 * agree on one contract without importing each other.
 */

/**
 * The brief fields the reference face carries, in the tell editor's display
 * order (= `JOB_BRIEF_FIELDS`).
 */
export const JOB_REFERENCE_BRIEF_FIELDS = [
  "meetCriteria",
  "declineCriteria",
  "salaryLatitude",
  "talkingPoints",
] as const;

export type JobReferenceBriefField = (typeof JOB_REFERENCE_BRIEF_FIELDS)[number];

/** The brief's reference projection: the four UI fields, nothing else. */
type JobReferenceBrief = Record<JobReferenceBriefField, string | null>;

export interface JobReferenceView {
  posting: JobPosting;
  organizationName: string;
  companyIntro: string | null;
  /** `null` when no brief exists yet. */
  brief: JobReferenceBrief | null;
  /** The brief's CURRENT version counter; `null` when no brief exists. */
  briefVersion: number | null;
}

/** The loader's body: unknown, cross-organization and unpublished are one `view: null`. */
export interface JobReferenceData {
  view: JobReferenceView | null;
}
