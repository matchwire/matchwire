/**
 * Session-expiry deep-link restoration (returnTo). The realm gates attach the
 * refused GET's path+query to their sign-in URL, and every sign-in completion
 * path routes its destination through ONE validator; anything the validator
 * refuses falls back to the realm's default destination, never an error.
 *
 * The validator is the whole open-redirect story:
 * - same-origin relative paths only, in a charset mirroring better-auth's own
 *   relative-callbackURL rule — so a value accepted here can never be refused
 *   (403) downstream when forwarded as `callbackURL` to the magic-link,
 *   social-OAuth, or SSO starts;
 * - dot-segments are resolved BEFORE the realm fence (`/settings/../org/x`
 *   is judged as `/org/x`);
 * - a single-fetch data URL (`<path>.data`) is never a destination: it is
 *   the fetch artifact behind a document, not a page, so it is refused
 *   before the fence whatever prefix it sits under — the gates
 *   hand the validator the DOCUMENT path (`documentPath`) instead;
 * - realm-fenced by the prefix tables below (route matching is
 *   case-insensitive, so the fence compares lowercased): a candidate
 *   returnTo never points into staff surfaces and vice versa, and the
 *   entrance/auth surfaces themselves are never a destination — a crafted
 *   cross-realm or sign-in-loop link degrades to the default landing.
 *
 * The two tables share no surface: `/decisions` is the candidate's and staff
 * decisions live under `/org/decisions`, which the staff table's `org` covers
 * (ADR-0240, D-126). Both are notification mails' landings, each returned to
 * by its own entrance.
 */

import { parseSettingsTab, SETTINGS_PARAM } from "../components/settings-params";
import {
  documentPath,
  documentSearchParams,
  isDataRequestPath,
  withQuery,
} from "../lib/document-request";

const CANDIDATE_SEGMENTS = [
  "reports",
  "settings",
  "profile",
  "privacy",
  "ready",
  "intent",
  "conditions",
  "calendar",
  // The retired /availability URL is still a shell route (301 stub).
  "availability",
  "connections",
  "consent",
  "search",
  "conversations",
  "applications",
  "engagements",
  "decisions",
  // The MCP OAuth surfaces are the second deliberate out-of-shell
  // entry (like /decisions): a signed-out authorization must survive the
  // sign-in round-trip, so /oauth/authorize (the login-resume trampoline)
  // and /oauth/consent are restorable destinations.
  "oauth",
  // The onboarding SMS-2FA sheet is the third deliberate
  // out-of-shell entry: an expired session mid-walk must land back on the
  // sheet, whose own loader re-gates every arrival. It carries the consent
  // face's returnTo; its own path arriving as that returnTo
  // unwraps one level to the destination it carried (/profile when bare),
  // so it never parks the continuation on itself.
  "security-setup",
] as const;

const STAFF_SEGMENTS = [
  // `candidates` covers the candidate rooms and their child pages (the
  // search index is retired, ADR-0134 — a 404 is a harmless destination
  // never minted by a gate).
  "candidates",
  "pools",
  "messages",
  "report",
  "evaluation-requests",
  "org",
  "company",
  "jobs",
] as const;

/**
 * Staff entrance/acceptance/onboarding surfaces under `/org` — never a
 * destination. `/org/onboarding` matters doubly: it consumes returnTo
 * itself, so admitting it would let a crafted link park the continuation
 * on the onboarding page forever.
 */
const STAFF_DENIED_PREFIXES = [
  "/org/signin",
  "/org/signout",
  "/org/signup",
  "/org/invite",
  "/org/onboarding",
  // The revision-notice interstitial consumes returnTo exactly
  // like /org/onboarding, so admitting it would park the continuation on
  // itself. The candidate face (/legal-notice) needs no row here: the
  // candidate fence is an allowlist and never admits it.
  "/org/legal-notice",
];

export type Realm = "candidate" | "staff";

/** Exported for the routes.ts-sync test only. */
export const RETURN_TO_SEGMENTS: Record<Realm, readonly string[]> = {
  candidate: CANDIDATE_SEGMENTS,
  staff: STAFF_SEGMENTS,
};

/**
 * better-auth's relative-path rule for callbackURL values, verbatim
 * (`matchesOriginPattern`, allowRelativePaths): leading `/` but not `//`,
 * `/\`, `/%2f`, `/%5c`; path charset `[\w\-.+/@]`; optional query charset
 * `[\w\-.+/=&%@]`. Percent-encoding is admitted in the query only, so
 * encoded parameter values survive while an encoded path can smuggle
 * nothing. Fragments, spaces, backslashes, and control characters are
 * excluded by the charsets themselves.
 */
const RELATIVE_PATH_PATTERN = /^\/(?!\/|\\|%2f|%5c)[\w\-.+/@]*(?:\?[\w\-.+/=&%@]*)?$/;

/** Fixed dummy origin a relative returnTo is resolved against, never rendered. */
const DUMMY_ORIGIN = "http://r";

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * The validated same-realm destination, or null for anything else: non-GET
 * gates, tampered links, cross-realm targets, entrances, resource APIs, and
 * every open-redirect shape (absolute URLs, `//`, `/\`, encoded variants,
 * traversal into a fenced prefix).
 */
export function sanitizeRealmReturnTo(realm: Realm, value: unknown): string | null {
  if (typeof value !== "string" || !RELATIVE_PATH_PATTERN.test(value)) return null;
  // Resolve dot-segments against a fixed dummy origin; the charset above
  // already pins the value relative, the origin check is belt-and-braces.
  const url = new URL(value, DUMMY_ORIGIN);
  if (url.origin !== DUMMY_ORIGIN) return null;
  // Judged on the raw pathname: React Router reads the suffix case-sensitively,
  // so `/x.DATA` is an ordinary (if non-existent) document and stays with the
  // fence below.
  if (isDataRequestPath(url.pathname)) return null;
  const pathname = url.pathname.toLowerCase();
  if (
    realm === "staff" &&
    STAFF_DENIED_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix))
  ) {
    return null;
  }
  // The bare root is the CANDIDATE home (ADR-0240): staff home and the staff
  // settings deep links live under `/org`, which the `org` segment below
  // already admits with its query intact. So `/` is a candidate destination
  // and never a staff one, whatever its query says — no staff gate mints it,
  // and a staff sign-in link minted before the split degrades to the staff
  // default landing. The candidate deep links are `/?settings=<tab>`, and the
  // tab vocabulary is realm-split: a candidate returnTo carrying
  // a staff-only tab (the EE bundle's `developer`) restores nothing
  // the candidate modal could show (`ai` is a candidate tab too).
  if (pathname === "/") {
    if (realm === "staff") return null;
    const settingsValue = url.searchParams.get(SETTINGS_PARAM);
    return settingsValue !== null && parseSettingsTab(settingsValue, "candidate") === null
      ? null
      : `${url.pathname}${url.search}`;
  }
  const allowed = RETURN_TO_SEGMENTS[realm].some((segment) =>
    matchesPrefix(pathname, `/${segment}`),
  );
  return allowed ? `${url.pathname}${url.search}` : null;
}

/**
 * Base + returnTo assembly shared by every gate redirect: the refused
 * document's path+query is attached when it is a restorable GET
 * destination. Non-GET refusals (an action whose session expired mid-form)
 * keep the plain base — replaying a POST target as a GET landing is not a
 * restoration.
 *
 * A CLIENT-side navigation's loader fetch arrives as the React Router
 * single-fetch manifest URL (`<path>.data` plus `_routes`, `/_.data` for
 * `/` and `/org/_.data` for `/org/`): restore the DOCUMENT it stands for,
 * never the fetch artifact — the validator refuses every `.data` path
 * outright, so an un-stripped one would silently drop the
 * restoration. The gate therefore turns the path back into the document
 * BEFORE handing it over; that rule lives in `lib/document-request.ts`
 * (`documentPath`), and the query is the request's own, byte for byte,
 * minus a data request's `_routes`.
 */
function restorableLocation(realm: Realm, base: string, request: Request): string {
  const returnTo = restorableDestination(realm, request);
  if (returnTo === null) return base;
  return `${base}?returnTo=${encodeURIComponent(returnTo)}`;
}

/**
 * The refused document's own path+query as a validated destination, or null
 * (a non-GET refusal, or a document the realm fence does not admit). `drop`
 * names one query parameter the caller carries by another route; the query is
 * re-serialized only when that parameter is actually present.
 */
function restorableDestination(realm: Realm, request: Request, drop?: string): string | null {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  const pathname = documentPath(url.pathname);
  if (isDataRequestPath(url.pathname)) url.searchParams.delete("_routes");
  if (drop !== undefined && url.searchParams.has(drop)) url.searchParams.delete(drop);
  return sanitizeRealmReturnTo(realm, `${pathname}${url.search}`);
}

/** Where a realm gate sends a signed-out request: the entrance itself. */
export function signInLocation(realm: Realm, request: Request): string {
  return restorableLocation(realm, realm === "candidate" ? "/signin" : "/org/signin", request);
}

/**
 * Where the staff account-state gates (forced first-password change, the
 * organization two-factor requirement) send an AUTHENTICATED request: the
 * shell-less onboarding surface, carrying the interrupted GET exactly like
 * {@link signInLocation} so finishing (or waiving) the requirement resumes
 * the original destination. `/org/onboarding` is fenced out of returnTo
 * above, so the location never nests into itself.
 */
export function staffOnboardingLocation(request: Request): string {
  return restorableLocation("staff", "/org/onboarding", request);
}

/**
 * Where the answer to a POST sends the person whose own save just put them
 * behind the two-factor gate (the admin without TOTP who required it on
 * `/org/auth`, D-258): the onboarding surface carrying the POSTED document's
 * path+query, exactly the string the gate would attach to a GET of the same
 * document — so the surface can make the move itself (a marked landing,
 * `landing-focus.tsx`) instead of being bounced by the next loader read.
 * Null when the posted path is not a restorable staff destination.
 */
export function staffOnboardingLocationAfterPost(request: Request): string | null {
  const url = new URL(request.url);
  const returnTo = sanitizeRealmReturnTo("staff", `${documentPath(url.pathname)}${url.search}`);
  if (returnTo === null) return null;
  return `/org/onboarding?returnTo=${encodeURIComponent(returnTo)}`;
}

/**
 * Where the legal-revision gate sends an AUTHENTICATED request
 * whose person still has stale configured documents: the realm's
 * shell-less notice page, carrying the interrupted GET exactly like
 * {@link staffOnboardingLocation} (`.data` stripping included). Both faces
 * are fenced out of returnTo — the staff one via `STAFF_DENIED_PREFIXES`,
 * the candidate one by the allowlist never containing it — so the location
 * never nests into itself.
 */
export function legalNoticeLocation(realm: Realm, request: Request): string {
  return restorableLocation(
    realm,
    realm === "candidate" ? "/legal-notice" : "/org/legal-notice",
    request,
  );
}

/**
 * Where the candidate first-run gates send an AUTHENTICATED person who has
 * not finished onboarding and asked for a page outside the three steps:
 * `/profile`, carrying the interrupted GET as `returnTo` exactly like
 * {@link legalNoticeLocation} (`.data` stripping included), so the three
 * steps can hand it on and the completion can land there. A valid
 * settings-modal parameter travels on `/profile` itself — the modal opens
 * over the step — and is left out of the destination, so it does not open a
 * second time on arrival. The three steps are outside the gate, so the
 * location never nests into itself.
 *
 * The candidate home's own gate does not call this: `/` is the default
 * landing, so it has nothing to carry.
 */
export function candidateOnboardingLocation(request: Request): string {
  const params = new URLSearchParams();
  const tab = parseSettingsTab(documentSearchParams(request).get(SETTINGS_PARAM), "candidate");
  if (tab !== null) params.set(SETTINGS_PARAM, tab);
  const returnTo = restorableDestination("candidate", request, SETTINGS_PARAM);
  if (returnTo !== null) params.set("returnTo", returnTo);
  return withQuery("/profile", params);
}

/**
 * The destination an onboarding step's own URL carries (`?returnTo=`), or
 * null when it carries none worth a landing: an absent or refused value, the
 * candidate home (the default landing already), and `/ready` itself (the
 * completion must never land back on its own step). One reading for the
 * step footers' hand-on, the `/ready` button's wording and the completion's
 * landing — the value is a carrier, the validator is the authority.
 */
export function candidateOnboardingReturnTo(request: Request): string | null {
  const returnTo = sanitizeRealmReturnTo(
    "candidate",
    documentSearchParams(request).get("returnTo"),
  );
  if (returnTo === null) return null;
  const pathname = new URL(returnTo, DUMMY_ORIGIN).pathname.toLowerCase().replace(/\/+$/, "");
  return pathname === "" || pathname === "/ready" ? null : returnTo;
}

/**
 * Where the staff first-run gates (the candidate gate's mirror) send
 * an AUTHENTICATED member who has not finished onboarding and asked for a page
 * outside their steps: `step` (the viewer's first step, `/company` for an
 * admin, `/org/ready` otherwise), carrying the interrupted GET as `returnTo`
 * so the steps can hand it on and the completion can land there. A valid
 * settings-modal parameter travels on the step itself and is left out of the
 * destination, so it does not open a second time on arrival. The staff home
 * (`/org`, whatever its query) is the default landing already and is never
 * attached; the steps are outside the gate, so the location never nests.
 */
export function staffFirstRunLocation(step: string, request: Request): string {
  const params = new URLSearchParams();
  const tab = parseSettingsTab(documentSearchParams(request).get(SETTINGS_PARAM), "staff");
  if (tab !== null) params.set(SETTINGS_PARAM, tab);
  const returnTo = staffFirstRunDestination(
    restorableDestination("staff", request, SETTINGS_PARAM),
  );
  if (returnTo !== null) params.set("returnTo", returnTo);
  return withQuery(step, params);
}

/**
 * The destination a staff first-run step's own URL carries (`?returnTo=`), or
 * null when it carries none worth a landing: an absent or refused value, the
 * staff home (the default landing already) and `/org/ready` itself (the
 * completion must never land back on its own step). One reading for the
 * company step's hand-on, the `/org/ready` button's wording and the
 * completion's landing — the value is a carrier, the validator is the
 * authority.
 */
export function staffFirstRunReturnTo(request: Request): string | null {
  return staffFirstRunDestination(
    sanitizeRealmReturnTo("staff", documentSearchParams(request).get("returnTo")),
  );
}

function staffFirstRunDestination(returnTo: string | null): string | null {
  if (returnTo === null) return null;
  const pathname = new URL(returnTo, DUMMY_ORIGIN).pathname.toLowerCase().replace(/\/+$/, "");
  return pathname === "/org" || pathname === "/org/ready" ? null : returnTo;
}
