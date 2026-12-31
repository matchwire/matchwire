import { data } from "react-router";
import { countDiscoveryCandidates } from "../candidates.server";
import { parseFacets } from "../candidate-facet-codec";
import { guardRead } from "../lib/transport-failure";
import type { Route } from "./+types/candidates-count";
import { requireFullStaff } from "../org.server";

/**
 * The live filter-match count is a resource route: the job brief editor's
 * debounced fit-count fetcher asks "how many would this facet combination
 * match?" while the staff member is still editing (the facet predicate
 * survives ADR-0134 as an internal read). Staff-gated (an unauthenticated
 * request redirects to /org/signin); the facet params ride the SAME wire
 * format and the SAME codec (`parseFacets`) as the pool rule editor, so the
 * live count and a stored rule can never disagree about a facet's meaning.
 * Malformed params are a typed 400 (stable machine-readable body, never a
 * 500 and never a raw error). The count is an aggregate — no person data is
 * disclosed and no impression is recorded (ADR-0072 logs shown results;
 * a total is not a result set).
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const facets = parseFacets(new URL(request.url).searchParams);
  if (facets === null) {
    throw data({ error: "invalid_search" }, { status: 400 });
  }
  // Include the viewer axis through the shared filter translation so live
  // counts apply the same exclusions as the result page.
  const count = await countDiscoveryCandidates(facets, session.personId);
  return { count };
}

/** A read cut off before the server's answer stays in the editor's count card (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}
