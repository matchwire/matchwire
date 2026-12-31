import { type JobPosting, jobLocationsOf } from "./job";

/**
 * The public face of a job posting — what an external publication discloses
 * to a reader who is not signed in (ADR-0082).
 *
 * ONE allowlist, ONE projector, read by every surface that shows the public
 * face: the employer's publication preview and the anonymous public page
 * draw the SAME return value, so "only what is really published" is a
 * property of identity rather than of two renderers agreeing. The allowlist
 * is the posting's own content — the recruiting entity's disclosure (name,
 * address, contact: ADR-0216 publishes contact as-is), the work, where and
 * how it is done, the terms, the requirements and the statutory labor
 * conditions. What never crosses: the contract's own bookkeeping
 * (`schemaVersion`), the occupation classification (a predicate for
 * matching, never a disclosure), the deprecated single `jobLocation` (folded
 * into the plural through `jobLocationsOf`), and the submission-material
 * declarations (a selection concern inside the marketplace). Everything a
 * posting RECORD carries beside its content — the job id, the version, the
 * assignee-only flag, who is assigned — is not on the input type at all.
 *
 * Pure and deterministic; the projection is a deep copy, so a renderer that
 * mutates its props cannot reach the stored document.
 */
export const PUBLIC_JOB_POSTING_FIELDS = [
  "title",
  "description",
  "hiringOrganization",
  "contact",
  "employmentType",
  "jobLocations",
  "remote",
  "officeFrequency",
  "applicantLocation",
  "visaSponsorship",
  "relocationSupport",
  "sideJobAcceptance",
  "languageRequirements",
  "experienceRequirement",
  "educationRequirement",
  "certificationRequirements",
  "baseSalary",
  "skills",
  "skillRequirements",
  "laborConditions",
] as const satisfies readonly (keyof JobPosting)[];

export type PublicJobPostingField = (typeof PUBLIC_JOB_POSTING_FIELDS)[number];

/** The projected public face: the allowlisted keys of {@link JobPosting}, nothing else. */
export type PublicJobPostingView = Pick<JobPosting, PublicJobPostingField>;

/**
 * Posting keys that never reach the public face. Spelled out (rather than
 * derived) so a key added to the contract must be classified on one side or
 * the other — the unit test walks the schema shape and fails on an
 * unclassified key.
 */
export const NON_PUBLIC_JOB_POSTING_FIELDS = [
  "schemaVersion",
  "occupations",
  "jobLocation",
  "materialRequirements",
] as const satisfies readonly Exclude<keyof JobPosting, PublicJobPostingField>[];

/** Project a parsed posting to its public face — the allowlisted keys, deep-copied. */
export function publicJobPostingView(posting: JobPosting): PublicJobPostingView {
  const view: Partial<Record<PublicJobPostingField, unknown>> = {};
  for (const field of PUBLIC_JOB_POSTING_FIELDS) {
    // The work location is read through the ONE read-through (`jobLocationsOf`),
    // so a legacy single `jobLocation` publishes as the plural list.
    if (field === "jobLocations") continue;
    const value = posting[field];
    if (value !== undefined) view[field] = structuredClone(value);
  }
  const locations = jobLocationsOf(posting);
  if (locations.length > 0) view.jobLocations = [...locations];
  return view as PublicJobPostingView;
}

/** The app-relative path prefix of the public job pages. */
export const PUBLIC_JOB_PATH_PREFIX = "/public/jobs";

/**
 * The app-relative path of ONE job's public page: `/public/jobs/<jobId>`.
 * The web shows it and the MCP tools return it, each joined to the public
 * web origin (`MW_PUBLIC_WEB_URL`) by the transport that knows it; the path
 * itself has one home so the two faces cannot drift.
 */
export function publicJobPath(jobId: string): string {
  return `${PUBLIC_JOB_PATH_PREFIX}/${jobId}`;
}

/**
 * The ONE public model an anonymous surface reads (ADR-0082): the projected
 * `view` plus the publication facts a page and its structured data both
 * state. Posting content enters ONLY through `view`, so the allowlist above
 * is the whole disclosure — this type carries no posting key of its own, and
 * {@link PUBLIC_JOB_PUBLICATION_FIELDS} pins its key set by identity so a
 * new fact must be classified here rather than slipping in beside the view.
 *
 * The publication facts are the employer's stated ones, never derived: the
 * original listing date and the deadline the grant recorded, and the latest
 * `job_versions` instant (when the advertised conditions last changed). The
 * delivery instants (`first_published_at` / `content_updated_at`) are not
 * carried — they are a delivery ledger, not a disclosure.
 */
export interface PublicJobPublication {
  /** The immutable job id — the only material of the URL and the `identifier`. */
  jobId: string;
  /** `publicJobPostingView(posting)` — the whole of the posting's disclosure. */
  view: PublicJobPostingView;
  /** The employer's original listing date (`job_external_publications.original_published_at`), ISO 8601 UTC. */
  originalPublishedAt: string;
  /** The listing deadline (`job_external_publications.valid_through`), ISO 8601 UTC. */
  validThrough: string;
  /** The latest `job_versions.created_at` — when the advertised conditions last changed, ISO 8601 UTC. */
  postingUpdatedAt: string;
}

/** The model's key set, pinned by identity (the test walks it both ways). */
export const PUBLIC_JOB_PUBLICATION_FIELDS = [
  "jobId",
  "view",
  "originalPublishedAt",
  "validThrough",
  "postingUpdatedAt",
] as const satisfies readonly (keyof PublicJobPublication)[];

// `keyof` in both directions: every model key is in the tuple, every tuple
// entry is a model key (the `satisfies` above), so the two cannot drift.
type _PublicJobPublicationKeysCovered =
  Exclude<keyof PublicJobPublication, (typeof PUBLIC_JOB_PUBLICATION_FIELDS)[number]> extends never
    ? true
    : never;
const _publicJobPublicationKeysCovered: _PublicJobPublicationKeysCovered = true;
void _publicJobPublicationKeysCovered;

/**
 * The anonymous face of ONE job URL — the discriminated answer every
 * anonymous surface reads. Four arms, decided in this order by the ONE
 * judgement in `@matchwire/db`, which `getPublicJobFace` answers by id and the
 * page reads of the sitemap and the index apply to each row:
 *
 * - `absent` — nothing to tell: a malformed or unknown id, no external
 *   permission, a withdrawn permission, or content short of the readiness
 *   items. The page's 404, with no title, name or reason (no oracle).
 * - `closed` — the recruitment ended: the requisition is `filled` or
 *   `closed`, or the listing deadline passed on the DB clock. The page's
 *   410 with the two-line face.
 * - `paused` — the recruitment stands but is not taking anyone now: the
 *   employer took the job off the market after permitting it, or the
 *   requisition is `on_hold`. The page's 200 with `noindex`.
 * - `public` — the eligible model, {@link PublicJobPublication}.
 *
 * The two stated arms carry EXACTLY the mock's meta line — the title and the
 * recruiting entity's name — and nothing else: no body, wage, location,
 * contact, address, deadline, organization id or version. The key set is
 * pinned by identity ({@link PUBLIC_JOB_FACE_STATE_FIELDS}) and projected by
 * ONE function ({@link publicJobFaceState}) so a fact cannot slip in beside
 * the two names.
 */
export type PublicJobFace =
  | { kind: "public"; publication: PublicJobPublication }
  | PublicJobFaceState
  | { kind: "absent" };

/** The two stated arms — `closed` (410) and `paused` (200 noindex) — sharing one shape. */
export interface PublicJobFaceState {
  kind: "closed" | "paused";
  /** The immutable job id — the URL's material, so the face can name its own URL. */
  jobId: string;
  /** The posting's title, the mock's meta line's first half. */
  title: string;
  /** The recruiting entity's name, the meta line's second half. */
  organizationName: string;
}

/** The stated arms' key set, pinned by identity (the test walks it both ways). */
export const PUBLIC_JOB_FACE_STATE_FIELDS = [
  "kind",
  "jobId",
  "title",
  "organizationName",
] as const satisfies readonly (keyof PublicJobFaceState)[];

type _PublicJobFaceStateKeysCovered =
  Exclude<keyof PublicJobFaceState, (typeof PUBLIC_JOB_FACE_STATE_FIELDS)[number]> extends never
    ? true
    : never;
const _publicJobFaceStateKeysCovered: _PublicJobFaceStateKeysCovered = true;
void _publicJobFaceStateKeysCovered;

/**
 * Project a posting to a stated arm: the two names, copied as strings, and
 * nothing else of the posting. Pure; the only constructor of the arm.
 */
export function publicJobFaceState(
  kind: PublicJobFaceState["kind"],
  jobId: string,
  posting: Pick<JobPosting, "title" | "hiringOrganization">,
): PublicJobFaceState {
  return { kind, jobId, title: posting.title, organizationName: posting.hiringOrganization.name };
}
