import { redirect } from "react-router";

/**
 * The one-shot "that job was not found" notice carried across the job room's
 * redirect back to the jobs list. A job room that cannot be shown — a missing
 * id, a malformed one, or a job outside the viewer's organization — answers
 * with the list, and the list says once that the job was not found. The
 * notice never tells those cases apart: a person outside the organization
 * must not learn that the job exists. It rides the search notice's raw-header
 * cookie shape (no flash mechanism exists): the redirect sets it, the jobs
 * loader reads it and clears it, so a reload shows the list without it.
 */
const JOBS_MISSING_COOKIE = "mw_jobs_missing";
const JOBS_MISSING_MAX_AGE_SECONDS = 60;

// Path=/ on purpose: the SPA loader fetch hits `/jobs.data`, which does NOT
// path-match a `Path=/jobs` cookie (RFC 6265 §5.1.4), so a narrower path
// would hide the notice from every client-side navigation.
const cookieAttributes = (maxAge: number): string => {
  const attributes = ["Path=/", `Max-Age=${maxAge}`, "SameSite=Lax", "HttpOnly"];
  if (process.env.NODE_ENV === "production") attributes.push("Secure");
  return attributes.join("; ");
};

/** The job room's answer when the job cannot be shown: the list, with the notice armed. */
export function missingJobRedirect(): Response {
  return redirect("/jobs", {
    headers: {
      "Set-Cookie": `${JOBS_MISSING_COOKIE}=1; ${cookieAttributes(JOBS_MISSING_MAX_AGE_SECONDS)}`,
    },
  });
}

/** Whether the request carries the armed notice. */
export function hasMissingJobNotice(cookieHeader: string | null): boolean {
  if (cookieHeader === null) return false;
  return cookieHeader.split(";").some((pair) => pair.trim() === `${JOBS_MISSING_COOKIE}=1`);
}

/** Clears the notice once the jobs loader has consumed it. */
export function clearMissingJobNoticeHeaders(): Headers {
  return new Headers({ "Set-Cookie": `${JOBS_MISSING_COOKIE}=; ${cookieAttributes(0)}` });
}
