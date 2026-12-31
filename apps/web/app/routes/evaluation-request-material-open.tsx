import { STRICT_UUID_PATTERN } from "@matchwire/schema";
import { data, redirect } from "react-router";
import { openEvaluationCandidateMaterial } from "../evaluation-requests.server";
import { requireStaffSession } from "../staff-session.server";
import type { Route } from "./+types/evaluation-request-material-open";

/**
 * `GET /evaluation-requests/:requestId/candidates/:personId/materials/:sourceId/open`
 * — where a résumé row of the evaluation page's candidate details panel opens
 * (`?download=1` downloads). The entrance is the panel's own, the
 * same function its read passes: the request is visible to this session
 * (its requester, its evaluator — the evaluator role included — or an admin)
 * and the person is among its items. The disclosure gate (ADR-0159, toward
 * the organization) and the record are the room's choke, unchanged: every
 * serve appends its `viewed`/`downloaded` row — which names the organization
 * and the material, never the person who looked — before anything leaves. A
 * request this session may not see, a person outside its items, a closed
 * gate, another person's or a deleted material and tampered ids all answer
 * one identical 404 with nothing recorded. No default export:
 * a resource, never a rendered page.
 */
export async function loader({ request, params }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const { requestId, personId, sourceId } = params;
  if (![requestId, personId, sourceId].every((id) => STRICT_UUID_PATTERN.test(id))) {
    throw data(null, { status: 404 });
  }
  const target = await openEvaluationCandidateMaterial(
    { organizationId: session.organizationId },
    {
      requestId,
      personId,
      sourceId,
      viewerPersonId: session.personId,
      download: new URL(request.url).searchParams.get("download") === "1",
    },
  );
  if (target === null) throw data(null, { status: 404 });
  if (target.via === "redirect") return redirect(target.url);
  return new Response(target.body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...(target.disposition !== null && { "content-disposition": target.disposition }),
    },
  });
}
