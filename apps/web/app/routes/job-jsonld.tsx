import { toSchemaOrgJobPosting } from "@matchwire/schema";
import { loadJobPosting } from "../jobs.server";
import type { Route } from "./+types/job-jsonld";
import { requireFullStaff } from "../org.server";

/**
 * The schema.org JobPosting JSON-LD export is a resource route that is
 * session-required and organization-scoped like every /jobs* surface; the body is
 * the boundary projection of the STORED posting (the canonical document
 * stays the contract, ADR-0065).
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const record = await loadJobPosting(
    { organizationId: session.organizationId },
    session.personId,
    params.jobId,
  );
  if (record === null) {
    throw new Response("Not Found", { status: 404 });
  }
  return new Response(`${JSON.stringify(toSchemaOrgJobPosting(record.posting), null, 2)}\n`, {
    headers: { "Content-Type": "application/ld+json; charset=utf-8" },
  });
}
