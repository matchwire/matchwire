import { STRICT_UUID_PATTERN } from "@matchwire/schema";
import { data, redirect } from "react-router";
import { resolveMaterialFileUrl } from "../import-tray.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/profile-material-file";

/**
 * The materials shelf's open/download target: a resource route
 * that 302s the OWNER to a short-TTL presigned GET of their stored
 * original (`?download=1` adds the attachment disposition). The session's
 * own person is the only addressable subject; a missing row, another
 * person's `sourceId`, a row without a stored object, and a storage-less
 * install all answer the SAME 404 — no existence oracle. Unauthenticated
 * requests bounce to sign-in (the candidate-session guard).
 */
export async function loader({ request, params }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const sourceId = params.sourceId ?? "";
  // Tampered (non-UUID) ids answer the same not-found, never a 500.
  if (!STRICT_UUID_PATTERN.test(sourceId)) throw data(null, { status: 404 });
  const target = await resolveMaterialFileUrl(session.personId, sourceId, {
    download: new URL(request.url).searchParams.get("download") === "1",
  });
  if (target === null) throw data(null, { status: 404 });
  return redirect(target);
}
