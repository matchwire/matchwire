import { assertFetchableUrl } from "@matchwire/vc";
import { data } from "react-router";
import {
  checkFaviconRateLimit,
  FALLBACK_FAVICON_BYTES,
  FAVICON_DEFAULT_CACHE_CONTROL,
  FAVICON_FETCHED_CACHE_CONTROL,
  fetchFavicon,
  parseFaviconDomain,
} from "../favicon.server";
import { getCandidateSession } from "../session.server";
import { getStaffSession } from "../staff-session.server";
import type { Route } from "./+types/api-favicon";

/**
 * Authenticated GET-only favicon proxy. It keeps external requests off the client
 * for CSP and privacy.
 *
 * A domain that is malformed or written as a private target is rejected with 400.
 * Remote failures, a name whose resolved address the same rules refuse, non-images,
 * oversize responses, and unsafe redirects return the bundled icon with 200 so
 * clients need no failure branch. Fetch validation lives in `favicon.server.ts`.
 *
 * Both 200 answers stay in the asking person's browser: seven days for a fetched icon, an hour for the
 * default one. The answer exists only for a signed-in person, so it names `Vary: Cookie` — the browser
 * reuses it while it sends the cookies it asked with, and asks again once they change (signed out there,
 * or signed in as someone else). A session ended on the server leaves the cookie, and so the stored
 * icon, in that browser. The outer indexing policy lets only an answer that says so keep these lifetimes.
 */

const KEPT_BY_THE_ASKING_BROWSER = { vary: "Cookie" } as const;

function fallbackResponse(): Response {
  return new Response(FALLBACK_FAVICON_BYTES as BodyInit, {
    headers: {
      // The fallback is a bundled PNG; this route never emits SVG.
      "content-type": "image/png",
      "cache-control": FAVICON_DEFAULT_CACHE_CONTROL,
      ...KEPT_BY_THE_ASKING_BROWSER,
      "x-content-type-options": "nosniff",
    },
  });
}

export async function loader({ request }: Route.LoaderArgs) {
  const staff = await getStaffSession(request);
  const candidate = staff === null ? await getCandidateSession(request) : null;
  const session = staff ?? candidate;
  if (session === null) {
    throw data({ error: "unauthorized" }, { status: 401 });
  }
  const domain = parseFaviconDomain(new URL(request.url).searchParams.get("domain"));
  if (domain === null) {
    throw data({ error: "invalid_domain" }, { status: 400 });
  }
  try {
    // Reject private and local targets before fetching; remote availability
    // failures use the fallback instead.
    assertFetchableUrl(`https://${domain}/favicon.ico`);
  } catch {
    throw data({ error: "invalid_domain" }, { status: 400 });
  }
  // Rate limiting blocks only outbound work; serving the bundled fallback is
  // safe. The bucket is the PERSON — abuse protection follows whoever is
  // fetching, and the candidate arm carries no organization (ADR-0070).
  const allowed = await checkFaviconRateLimit(session.personId);
  const icon = allowed ? await fetchFavicon(domain) : null;
  if (icon === null) return fallbackResponse();
  return new Response(icon.bytes as BodyInit, {
    headers: {
      "content-type": icon.contentType,
      "cache-control": FAVICON_FETCHED_CACHE_CONTROL,
      ...KEPT_BY_THE_ASKING_BROWSER,
      "x-content-type-options": "nosniff",
    },
  });
}

export async function action() {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}
