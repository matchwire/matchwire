import { type AnyDb, getDb, getPublicJobFace } from "@matchwire/db";
import { publicJobPath, UUID_PATTERN } from "@matchwire/schema";

/**
 * The job context an entrance surface draws when the person arrived from a
 * public job (the approved mock's `context()`, D-082): the title and the
 * company name under the prompt to resume, and the way back to the public page.
 * Resolved from the VALIDATED returnTo only — `sanitizeRealmReturnTo`'s
 * output, never the request's raw URL — and read through the ONE anonymous
 * judgement `getPublicJobFace` (ADR-0234), so the entrance can never name a
 * job the anonymous page would not: a market-only job, a draft, a withdrawn
 * permission and a missing id are all `absent` there and `null` here.
 * Read-only: nothing is written on any arm.
 */
export interface JobContinuation {
  jobId: string;
  /** The public face's stated arm: only `public` draws the context banner; all three draw the back link. */
  face: "public" | "closed" | "paused";
  title: string;
  organizationName: string;
  /** `/public/jobs/<jobId>` — the face the back link returns to. */
  publicHref: string;
}

/**
 * The job id a candidate returnTo carries, or `null`: exactly the one
 * segment under the `search` fence (`/search/<uuid>`, query ignored) and
 * nothing else — the candidate's own job page is the one destination the
 * public page mints (`/signin?returnTo=/search/<jobId>`). `/search`, a
 * deeper path, a non-UUID segment and every other fence are `null`.
 */
export function jobIdFromReturnTo(returnTo: string | null): string | null {
  if (returnTo === null) return null;
  const match = /^\/search\/([^/]+)$/.exec(new URL(returnTo, "http://r").pathname);
  if (match === null) return null;
  const jobId = match[1] ?? "";
  return UUID_PATTERN.test(jobId) ? jobId : null;
}

/** One face read for the id the returnTo carries; `absent` (and no id) is `null`. */
export async function resolveJobContinuation(
  db: AnyDb,
  returnTo: string | null,
): Promise<JobContinuation | null> {
  const jobId = jobIdFromReturnTo(returnTo);
  if (jobId === null) return null;
  const face = await getPublicJobFace(db, jobId);
  if (face.kind === "absent") return null;
  const publicHref = publicJobPath(jobId);
  if (face.kind === "public") {
    const { view } = face.publication;
    return {
      jobId,
      face: "public",
      title: view.title,
      organizationName: view.hiringOrganization.name,
      publicHref,
    };
  }
  return {
    jobId,
    face: face.kind,
    title: face.title,
    organizationName: face.organizationName,
    publicHref,
  };
}

/**
 * The route-side entry: the three candidate entrance loaders hand it their
 * validated returnTo. A returnTo naming no job answers `null` without
 * opening a database handle at all; only a `/search/<uuid>` reads the face.
 */
export async function jobContinuationFor(returnTo: string | null): Promise<JobContinuation | null> {
  if (jobIdFromReturnTo(returnTo) === null) return null;
  return await resolveJobContinuation(getDb(), returnTo);
}
