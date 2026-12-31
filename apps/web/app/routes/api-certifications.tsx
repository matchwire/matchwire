import { getDb, searchCertTerms } from "@matchwire/db";
import { data } from "react-router";
import { z } from "zod";
import { SUGGESTION_QUERY_MAX_LENGTH } from "../lib/suggestion-query";
import { guardRead } from "../lib/transport-failure";
import { getCandidateSession } from "../session.server";
import { getStaffSession } from "../staff-session.server";
import type { Route } from "./+types/api-certifications";

/**
 * GET-only certificate-name typeahead for both candidate and staff sessions,
 * over the harvested `cert_terms` aggregate (ADR-0155) — the `/api/skills`
 * twin. The choke point exposes only terms at the k-threshold and never
 * returns counts; empty queries short-circuit without database access.
 * Suggestions never affect ranking (ADR-0072/0104), and unlike
 * `/api/occupations` there is no growth queue to feed — the aggregate IS the
 * harvest.
 */

/** Query limit bounds shared with the certificate-term search choke point. */
const LIMIT_MIN = 1;
const LIMIT_MAX = 20;
const LIMIT_DEFAULT = 10;

/** Boundary ceiling on the free-text query (ADR-0153 SHORT tier). */
const querySchema = z.string().max(SUGGESTION_QUERY_MAX_LENGTH);

function clampLimit(raw: string | null): number {
  if (raw === null || raw === "") return LIMIT_DEFAULT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return LIMIT_DEFAULT;
  return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.trunc(parsed)));
}

export async function loader({ request }: Route.LoaderArgs) {
  const staff = await getStaffSession(request);
  const candidate = staff === null ? await getCandidateSession(request) : null;
  if (staff === null && candidate === null) {
    throw data({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(request.url);
  const query = querySchema.safeParse(url.searchParams.get("q") ?? "");
  if (!query.success) {
    throw data({ error: "invalid_query" }, { status: 400 });
  }
  const hits = await searchCertTerms(getDb(), {
    query: query.data,
    limit: clampLimit(url.searchParams.get("limit")),
  });
  return { hits };
}

/** A read cut off before the server's answer stays in the field that asked (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** Read when its field is typed in, never on a page's re-read. */
export { shouldRevalidateTypedSuggestions as shouldRevalidate } from "../lib/typed-suggestion-revalidate";

export async function action() {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}
