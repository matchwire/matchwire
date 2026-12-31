import { stripUrls } from "@matchwire/observability/scrub";
import type { BetterAuthOptions } from "better-auth";
import { errorLogLines, logServerError } from "../error-log.server";

/**
 * The auth library's logger, routed through the web server's error writer
 * (error-log.server.ts) so a database error it reports carries the statement
 * and never its parameters. Both realms use it. The library's other stderr
 * path — an exception its endpoint did not shape as an `APIError` — leaves
 * the handler (`onAPIError.throw`, see the realm options) and reaches the
 * same writer through the framework's error boundary; a 5xx the library
 * shaped itself is written by the realm's interceptor through
 * {@link logAuthServerFailure}.
 */

type AuthLogger = NonNullable<BetterAuthOptions["logger"]>;

/**
 * The 1.7 library warns at init when no `baseURL` is pinned. Both realms run
 * pinless BY DESIGN: the public origin is derived per request
 * through `requestOriginTrust` and `canonicalPublicRequest`, so the warning
 * describes the configured posture, not a fault, and stays out of the
 * server's own output (the access-log suite reads stderr whole).
 */
const PINLESS_BASE_URL_WARNING = "Base URL is not set";

/**
 * The library's logger, with the default's stream per level: `error` and
 * `warn` to stderr, the rest to stdout. Of the extra arguments, an `Error` is
 * folded by the writer and a string is written as given; anything else — an
 * object the library attaches — is not written.
 */
export const authLogger: AuthLogger = {
  log(level, message, ...args) {
    if (level === "warn" && message.includes(PINLESS_BASE_URL_WARNING)) return;
    const extra = args.flatMap((arg) => {
      if (arg instanceof Error) return errorLogLines(arg);
      return typeof arg === "string" ? [arg] : [];
    });
    const record = [`${level.toUpperCase()} [Better Auth]: ${message}`, ...extra].join("\n");
    if (level === "error") console.error(record);
    else if (level === "warn") console.warn(record);
    else console.log(record);
  },
};

/**
 * A 5xx the library answered — an `APIError` its endpoint shaped as a server
 * failure, which `onAPIError.throw` hands back to the router UNWRITTEN (the
 * 1.7 router writes a thrown hook's exception raw, parameters included, so
 * no error hook is mounted) — is written by the realm's interceptor as one
 * folded record (ADR-0247): the realm, the method, the path with any secret
 * segment replaced by its pattern, and the status. Never the query string,
 * never the body. A 4xx is expected traffic and stays unwritten as the
 * default kept it. The response is returned as it was.
 */
export function logAuthServerFailure(
  realm: "candidate" | "staff",
  request: Request,
  response: Response,
): Response {
  if (response.status >= 500) {
    const path = stripUrls(new URL(request.url).pathname);
    logServerError(
      new Error(`better-auth ${realm} ${request.method} ${path} answered ${response.status}`),
    );
  }
  return response;
}
