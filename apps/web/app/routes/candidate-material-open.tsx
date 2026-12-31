import { STRICT_UUID_PATTERN } from "@matchwire/schema";
import { data, redirect } from "react-router";
import { recordAndResolveRoomMaterialTarget } from "../candidates.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/candidate-material-open";

/**
 * The employer-side material open/download redirect (ADR-0159):
 * staff-only (`candidates:view`), and every serve is a RECORDED disclosure —
 * the choke re-judges the ADR-0159 gate and appends the `viewed`/`downloaded`
 * row before anything is served. The row names the grantee organization and
 * the material, never the staff member who opened it. Stored originals
 * redirect to a short-TTL presigned GET; a pasted body is written out as
 * plain text. A closed gate, a foreign or deleted material, a URL
 * import row, a storage-less file row,
 * and tampered ids all answer one identical 404 — never an existence oracle,
 * never a 500.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const personId = params.personId ?? "";
  const sourceId = params.sourceId ?? "";
  if (!STRICT_UUID_PATTERN.test(personId) || !STRICT_UUID_PATTERN.test(sourceId)) {
    throw data(null, { status: 404 });
  }
  const download = new URL(request.url).searchParams.get("download") === "1";
  const target = await recordAndResolveRoomMaterialTarget(
    { organizationId: session.organizationId },
    { personId, sourceId, download },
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
