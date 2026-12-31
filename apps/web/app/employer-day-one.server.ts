import { getCompanyProfile, getDb } from "@matchwire/db";
import type { DisclosureContext } from "@matchwire/schema";

/**
 * State-dependent day-one entry. With zero published jobs, an empty company profile leads to "describe the
 * company" (`/company`); a completed profile leads to "write the first job posting" (`/jobs/new`). The report's
 * empty state and home's day-one status use this same derivation, so home links directly to the next task.
 */
export type EmployerDayOneHref = "/company" | "/jobs/new";

export async function employerDayOneHref(context: DisclosureContext): Promise<EmployerDayOneHref> {
  const company = await getCompanyProfile(getDb(), context);
  const companyEmpty =
    company === null ||
    (company.intro === undefined && company.facts === undefined && company.links === undefined);
  return companyEmpty ? "/company" : "/jobs/new";
}
