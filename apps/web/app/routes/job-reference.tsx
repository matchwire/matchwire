import { getDb, getJobBriefRecord } from "@matchwire/db";
import { data } from "react-router";
import { loadCompanyDoc } from "../company.server";
import { getLocale } from "../i18n/i18next.server";
import { loadJobPosting, viewerOrganizationName } from "../jobs.server";
import { withOccupationNames } from "../occupation-names.server";
import type { JobReferenceView } from "../lib/job-reference";
import { guardRead } from "../lib/transport-failure";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/job-reference";

/**
 * The parallel-reference read: a decision surface opens the job's
 * posting and brief NEXT TO the candidate being judged, through one fetcher
 * read. Gated by `jobs:view` (the job's own reading permission). Unknown,
 * cross-organization and unpublished jobs are one indistinguishable
 * not-found — a status-404 `view: null` returned (never thrown), so the
 * host surface reading this through a fetcher keeps its own page intact.
 * This loader records NOTHING: every read it composes (posting,
 * organization name, company intro, brief) is a record-free choke read —
 * no impression (ADR-0072 logs ranked exposure; a deliberately opened
 * reference is not a result set) and no disclosure event (nothing crosses
 * to the candidate realm). The brief rides as the four UI fields only.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const orgContext = { organizationId: session.organizationId };
  const record = await loadJobPosting(orgContext, session.personId, params.jobId);
  if (record === null || record.publishedAt === null) {
    return data({ view: null }, { status: 404 });
  }
  const [organizationName, company, briefRecord] = await Promise.all([
    viewerOrganizationName(orgContext),
    loadCompanyDoc(orgContext),
    getJobBriefRecord(getDb(), orgContext, params.jobId),
  ]);
  const view: JobReferenceView = {
    posting: await withOccupationNames(getLocale(context), record.posting),
    organizationName,
    companyIntro: company.doc.intro,
    brief:
      briefRecord === null
        ? null
        : {
            meetCriteria: briefRecord.brief.meetCriteria,
            declineCriteria: briefRecord.brief.declineCriteria,
            salaryLatitude: briefRecord.brief.salaryLatitude,
            talkingPoints: briefRecord.brief.talkingPoints,
          },
    briefVersion: briefRecord?.version ?? null,
  };
  return { view };
}

/**
 * A read cut off before the server's answer stays in the reference panel, or
 * in silence when nobody opened it (D-295).
 */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

// A selection move of the hosting surface re-reads nothing here, and neither
// does an in-panel decision write (no decision changes a job's reference) — the
// decision surfaces keep this read resident, and a navigation waits for every
// read it carries.
export { shouldRevalidateDecisionInertRead as shouldRevalidate } from "../lib/selection-revalidate";
