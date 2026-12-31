/**
 * Content-Type gate: root middleware normalizes requests with bodies and non-form content types to a concise
 * machine-readable 415 JSON response.
 *
 * The web tier accepts only the two form media types (ADR-0077: humans use forms; agents use MCP/REST), except
 * for explicitly exempt handlers that read their own body. This structurally protects every route action that
 * calls `request.formData()`. Previously an unexpected JSON POST made `formData()` throw, producing a 500
 * and Sentry noise. A middleware `Response` is not an error and bypasses `handleError`. The short-circuit pattern
 * follows `preview-gate.server.ts`.
 */
import { type EditionWebBuild, editionWebBuild } from "./edition-web-build.server";

/**
 * Pass through only handlers that read their own body:
 * - both better-auth realms (ADR-0098);
 * - `/api/job-frame-count`, because a frame is a nested document whose contract is one JSON body parsed by
 *   `jobFrameSchema`. This resource route has no form encoding or URL codec and never calls `formData()`;
 * - `/api/tunnel`, the envelope the Sentry SDK sends. A browser sends it as `text/plain` or with no
 *   `Content-Type` at all; the route never calls `formData()`, reads the body itself and refuses whatever
 *   does not carry this deployment's DSN.
 */
const EXEMPT_PATH_PREFIXES = [
  "/api/auth/",
  "/api/org-auth/",
  "/api/job-frame-count",
  "/api/tunnel",
] as const;

/**
 * Core routes, by the pattern the table spells, that answer for a file which
 * is mostly not there and never read a body: the IndexNow key file's route
 * takes every root `<name>.txt` nothing else answers, and its action answers
 * 404 for all of them but the key's own file. Like the catch-all, route
 * absence outranks content-type policy there — a 415 would hint at a surface
 * that does not exist.
 */
const ABSENCE_ANSWERING_PATTERNS: ReadonlySet<string> = new Set([":indexNowKey.txt"]);

/** The complete set of form media types; no other request bodies are accepted. */
const FORM_MEDIA_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data"]);

/** Inspect only methods that can carry a body to an action. */
const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Lowercase media type excluding parameters after `;` (such as `multipart/form-data; boundary=…`). Missing
 * header is null.
 */
function mediaType(request: Request): string | null {
  const header = request.headers.get("Content-Type");
  if (header === null) return null;
  const semicolon = header.indexOf(";");
  return (semicolon === -1 ? header : header.slice(0, semicolon)).trim().toLowerCase();
}

/** What the gate reads of a request: React Router's middleware arguments, narrowed. */
interface GateArgs {
  request: Request;
  params: { readonly [key: string]: string | undefined };
  /** The matched route's own path pattern, such as `jobs/:jobId`. */
  pattern?: string;
}

/**
 * The gate for one build. `build` is what the build states about the EE web
 * module it was made with (edition-web-build.server.ts), or `null`.
 *
 * A route the module added passes whatever its `Content-Type` when its entry
 * declared `formContentTypeGate: "exempt"`: it reads its own body and never
 * calls `formData()`. The declaration belongs to the route, so it is matched
 * against the pattern of the route React Router matched, never against a
 * prefix of the pathname — a second route beside or under a declared one is
 * held to the rule. For the module's routes the declaration is the whole
 * answer: the core's own prefix list is not consulted for them, so a route
 * that declares nothing is held to the rule even on a path that begins like
 * one of the core's exempt ones. The core adds no path of its own for such a
 * route, and the build states a declaration only for a path it has held
 * against every core route, so a declaration cannot lift the rule from a
 * core route.
 */
export function createFormContentTypeGate(build: EditionWebBuild | null) {
  /** The module's routes by path: whether each declared itself outside the rule. */
  const declarations = new Map(
    (build?.routes ?? []).map((route) => [route.path, route.formContentTypeGate === "exempt"]),
  );
  return function formContentTypeGate(
    { request, params, pattern }: GateArgs,
    _next: () => Promise<unknown>,
  ): Response | undefined {
    if (!BODY_METHODS.has(request.method.toUpperCase())) return undefined;
    const { pathname } = new URL(request.url);
    // A pathname consumed entirely by a splat means the root catch-all matched: no registered route exists, the
    // `not-found` action answers 404 for every method and body, and it never calls `formData()`. Route absence
    // outranks content-type policy — a 415 here would hint at a surface that does not exist. A splat
    // inside a registered route (the better-auth realms) consumes only a suffix and falls through to the list.
    if (params["*"] !== undefined && pathname === `/${params["*"]}`) return undefined;
    // The pattern is the matched route's path as the table spells it, with or without a leading slash.
    const declared =
      pattern === undefined ? undefined : declarations.get(pattern.replace(/^\//, ""));
    if (declared === true) return undefined;
    // A core route that answers absence itself; a module's route cannot be spelled this way.
    if (
      declared === undefined &&
      pattern !== undefined &&
      ABSENCE_ANSWERING_PATTERNS.has(pattern.replace(/^\//, ""))
    ) {
      return undefined;
    }
    // `undefined` is a core route; `false` is a route of the module that declared nothing.
    if (
      declared === undefined &&
      EXEMPT_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))
    ) {
      return undefined;
    }
    const type = mediaType(request);
    if (type !== null && FORM_MEDIA_TYPES.has(type)) return undefined;
    // A missing header is also 415: valid native-form, useSubmit, and fetcher submissions always set Content-Type;
    // proceeding would only make `formData()` throw the same 500-producing TypeError.
    return Response.json({ error: "unsupported content type" }, { status: 415 });
  };
}

/**
 * Root server middleware, immediately after `previewGate` and before `i18nextMiddleware`. Returning `undefined`
 * continues the chain (React Router calls `next()`); returning a `Response` short-circuits the handler.
 */
export const formContentTypeGate = createFormContentTypeGate(editionWebBuild());
