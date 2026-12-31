import {
  PUBLIC_JOB_PATH_PREFIX,
  type PublicJobPostingView,
  type PublicJobPublication,
} from "@matchwire/schema";

/**
 * The anonymous job index's pure, client-safe half: the index
 * path of every numbered page, and the one projection a card draws. The
 * route's component renders these, so they live outside the `.server`
 * module (React Router strips server code from `loader` / `action` /
 * `headers` only); the page size, the absolute canonical and the loader's
 * body stay in `public-jobs.server.ts`.
 */

/** The index's query parameter: the 1-based page number. */
export const PUBLIC_JOBS_PAGE_PARAM = "page";

/** The index's app-relative path — the bare prefix for the first page, `?page=N` for every page after it. */
export function publicJobsIndexPath(page = 1): string {
  return page <= 1
    ? PUBLIC_JOB_PATH_PREFIX
    : `${PUBLIC_JOB_PATH_PREFIX}?${PUBLIC_JOBS_PAGE_PARAM}=${String(page)}`;
}

/** The facts a card's one line states — the same four the public page's chips draw, in the same order. */
export type PublicJobIndexFacts = Pick<
  PublicJobPostingView,
  "baseSalary" | "jobLocations" | "remote" | "officeFrequency" | "employmentType"
>;

/** One card: the two names and the four facts, from the model's allowlisted view and nothing else. */
export interface PublicJobIndexItem {
  jobId: string;
  title: string;
  organizationName: string;
  facts: PublicJobIndexFacts;
}

/** The card's projection of the public model — key by key, so a widened view cannot widen the card. */
export function publicJobIndexItem(model: PublicJobPublication): PublicJobIndexItem {
  const { view } = model;
  return {
    jobId: model.jobId,
    title: view.title,
    organizationName: view.hiringOrganization.name,
    facts: {
      baseSalary: view.baseSalary,
      jobLocations: view.jobLocations,
      remote: view.remote,
      officeFrequency: view.officeFrequency,
      employmentType: view.employmentType,
    },
  };
}
