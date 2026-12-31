/**
 * Request-derived same-origin trust for both better-auth realms (ADR-0098's "origins derive
 * from the request" posture made real).
 *
 * better-auth's form CSRF check compares the browser's Origin header against
 * the trusted-origin list. With no BETTER_AUTH_URL pin the init-time list is
 * empty, so every browser form sign-in (the /signin and /org/signin actions
 * forward `request` into the server API) died with 403 INVALID_ORIGIN. Passing
 * `trustedOrigins` as a FUNCTION makes both better-auth paths evaluate it per
 * request (`validateOrigin` on the direct server-API path,
 * `getTrustedOrigins` on the mounted /api/auth handler path) and MERGE the
 * result with the init-time list — so a configured pin keeps working and this
 * helper only ADDS the request's own origin.
 *
 * Trusting the request's own Host is the standard same-origin CSRF posture
 * (OWASP Origin-vs-target comparison): an attacker cannot control the Host
 * header the victim's browser sends. X-Forwarded-Host wins over Host to match
 * better-auth's own default proxy trust (`trustedProxyHeaders ?? true`); both
 * schemes are listed because a TLS-terminating proxy (Railway) leaves the
 * internal request on http while the public Origin is https — the host match
 * is the substance.
 */

import { APIError } from "better-auth/api";
import {
  type CountedPageAction,
  isPageActionCounted,
  pageActionCountPath,
} from "./page-action-count.server";

/**
 * `host[:port]` shape — DNS names, IPv4, or bracketed IPv6. Rejects anything
 * with a path, space, scheme, or other header-injection junk so a garbage
 * header can never mint a trusted origin.
 */
const HOST_PATTERN =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;

const MAX_TCP_PORT = 65535;

/**
 * The validated `host[:port]` from a header value, or undefined. Shared with
 * the og:image origin resolver so both request-derived origins apply
 * the identical validation.
 */
function validHost(value: string | null): string | undefined {
  if (value === null) return undefined;
  // Proxies may append hops as a comma list — the FIRST entry is the
  // client-facing host (the same convention better-auth itself follows).
  const host = value.split(",")[0]?.trim() ?? "";
  if (!HOST_PATTERN.test(host)) return undefined;
  // The pattern's \d{1,5} overshoots the TCP range — refuse 65536+ so the
  // contract is exact.
  const port = /:(\d{1,5})$/.exec(host)?.[1];
  if (port !== undefined && Number(port) > MAX_TCP_PORT) return undefined;
  return host;
}

/**
 * The origins implied by the request's own host: `[]` without a request or a
 * valid host header, otherwise both schemes of the validated
 * X-Forwarded-Host (preferred) or Host. Wired as `trustedOrigins` on BOTH
 * realm option factories — keep them identical (config-shape tests pin it).
 */
export function requestOriginTrust(request?: Request): string[] {
  // == also absorbs null: better-auth 1.6.23 only ever passes a Request or
  // undefined, but a future null must degrade to "trust nothing", not throw.
  if (request == null) return [];
  const host =
    validHost(request.headers.get("x-forwarded-host")) ?? validHost(request.headers.get("host"));
  if (host === undefined) return [];
  return [`http://${host}`, `https://${host}`];
}

/** The first comma-separated entry of `X-Forwarded-Proto` when it is http/https, else undefined. */
function forwardedScheme(value: string | null): "http" | "https" | undefined {
  const scheme = value?.split(",")[0]?.trim().toLowerCase();
  return scheme === "http" || scheme === "https" ? scheme : undefined;
}

/**
 * The origin a browser actually reached this request on: the validated
 * X-Forwarded-Host (preferred) or Host with the X-Forwarded-Proto scheme,
 * falling back to the request URL's own origin.
 *
 * Behind a TLS-terminating proxy (Railway) the internal request is plain http
 * on an internal host, so `request.url` alone would mint a URL nobody can
 * open — the forwarded headers decide. Used for absolute URLs that leave the
 * process: og:image tags and the links inside auth mail.
 */
export function publicOriginFromRequest(request: Request): string {
  const host =
    validHost(request.headers.get("x-forwarded-host")) ?? validHost(request.headers.get("host"));
  const requestUrl = new URL(request.url);
  if (host === undefined) return requestUrl.origin;
  const scheme =
    forwardedScheme(request.headers.get("x-forwarded-proto")) ??
    requestUrl.protocol.replace(/:$/, "");
  return `${scheme}://${host}`;
}

/**
 * The URL + headers of `request` with NO body, for handing to the better-auth
 * server API.
 *
 * Route actions read the form (`await request.formData()`) before calling the
 * auth helpers, so the Request passed down has a consumed body — and
 * better-auth clones `ctx.request` on its mail-sending branches (sign-up's
 * verification mail, sign-in's unverified-recovery mail, resend/verify).
 * Cloning a used body throws `TypeError: unusable` in undici, which surfaced
 * as a 500 on every production sign-up the moment SMTP was configured;
 * without SMTP those branches never run, so the defect stays invisible in
 * every mail-less environment.
 *
 * Only the URL and headers are ever read from it — request-derived origin
 * trust and the mail locale — so dropping the body costs nothing.
 */
export function bodylessRequest(request: Request): Request {
  return new Request(request.url, { headers: request.headers });
}

/**
 * A JSON `POST` to one endpoint of an auth realm, for the library's
 * in-process handler. The page's own action hands it over where the count of
 * attempts by address lives in the library's router, which a direct call of
 * the server API never enters.
 *
 * The request keeps the public origin and every header of the page's
 * request: the address the server left in `X-Forwarded-For`, `Origin`, the
 * cookies and the language. `Content-Length` is dropped because the form
 * body it measured is already read, and the JSON body has another length.
 */
export function authRouterRequest(request: Request, path: string, body: unknown): Request {
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Request(`${publicOriginFromRequest(request)}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

/** The library's names for the statuses its refusals carry. */
const REFUSAL_STATUS_NAMES: Partial<Record<number, ConstructorParameters<typeof APIError>[0]>> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  422: "UNPROCESSABLE_ENTITY",
  429: "TOO_MANY_REQUESTS",
  500: "INTERNAL_SERVER_ERROR",
};

/**
 * The refusal the router answered, as the error a direct call of the same
 * endpoint throws: the same status and the same body. Each realm's `refusal`
 * then finds the page's sentence for it, as it does for a thrown one.
 */
export async function refusedAuthAnswerAsError(response: Response): Promise<APIError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // An answer without a JSON body carries no code and gets the fallback sentence.
  }
  const name =
    REFUSAL_STATUS_NAMES[response.status] ??
    (response.status >= 500 ? "INTERNAL_SERVER_ERROR" : "BAD_REQUEST");
  return new APIError(
    name,
    typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined,
    {},
    // The answer's own status, also for one the table has no name for.
    response.status,
  );
}

/** Only the cookies of an answer, for the page's own redirect or data answer. */
export function cookiesOfAuthAnswer(response: Response): Headers {
  const headers = new Headers();
  for (const cookie of response.headers.getSetCookie()) headers.append("set-cookie", cookie);
  return headers;
}

/**
 * Whether a sign-in answer asks for the second factor. A two-factor account
 * answers the first factor with the challenge step in place of a session: the
 * twoFactor after-hook deleted the created session and parked the signed
 * pending cookie on the answer's headers.
 */
export function authAnswerAsksSecondFactor(answer: unknown): boolean {
  return (
    typeof answer === "object" &&
    answer !== null &&
    (answer as { twoFactorRedirect?: unknown }).twoFactorRedirect === true
  );
}

/** What the realm's router answered for the count of a page action. */
export type PageActionCount =
  /** The request passed and is counted. */
  | "within"
  /** The router's 429: the address has used up its count. */
  | "used-up"
  /** The router refused the request itself, as a client error other than 429. */
  | "refused";

/**
 * Count this page action of the request's address in the realm's router.
 * The action calls it before it reads or writes anything: the router counts
 * the request for the action's endpoint that only counts
 * (page-action-count.server.ts), by the address of the page's request. The
 * page answers `used-up` with 429 and `refused` with 403, each with its own
 * sentence. The router refuses a request itself when a `POST` that carries a
 * cookie names no origin the realm trusts. Anything else is a fault and is
 * thrown: a server error, or an answer that is not the endpoint's fixed body.
 */
export async function countPageAction(
  auth: { handler: (request: Request) => Promise<Response> },
  request: Request,
  basePath: string,
  action: CountedPageAction,
): Promise<PageActionCount> {
  const path = `${basePath}${pageActionCountPath(action)}`;
  const answer = await auth.handler(authRouterRequest(request, path, {}));
  if (answer.status === 429) return "used-up";
  if (answer.status >= 400 && answer.status < 500) return "refused";
  if (answer.status === 200) {
    const body: unknown = await answer.json().catch(() => null);
    if (isPageActionCounted(body)) return "within";
  }
  throw new Error(`auth router answered ${answer.status} for ${path}`);
}
