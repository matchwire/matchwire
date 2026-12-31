import type { Request, Response } from "express";

/**
 * Which browser origins may call the two MCP entrances (`docs/decisions/0277`).
 *
 * The MCP transport requires a server to check `Origin`, because a web page
 * can make a visitor's browser send requests to a server the visitor can
 * reach. Every named client connects from its own process or from its
 * vendor's servers and sends no `Origin`, so a request without the header
 * passes. A request that carries one comes from a page, and only a page of the
 * deployment's own origins is let on: the origin of `MW_PUBLIC_WEB_URL`, the
 * origin of `MW_PUBLIC_BACKEND_URL`, and each origin an operator lists in
 * `MW_MCP_ALLOWED_ORIGINS`. Everything else, the opaque origin `null`
 * included, is refused before the credential is looked up.
 */

interface OriginEnv {
  MW_PUBLIC_WEB_URL?: string;
  MW_PUBLIC_BACKEND_URL?: string;
  MW_MCP_ALLOWED_ORIGINS?: string;
}

/** The serialized origin of an http(s) URL, or undefined for anything else. */
function originOf(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  try {
    const url = new URL(text);
    // An opaque origin serializes as "null", which must never be allowed.
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The origins allowed to call the entrances. Read per request, never captured:
 * `process.env` may be set after the app was assembled, as for the challenges.
 * With nothing configured the set is empty, and every present `Origin` is
 * refused. A value that is not an http(s) URL adds nothing.
 */
export function allowedMcpOrigins(env: OriginEnv = process.env): ReadonlySet<string> {
  const origins = new Set<string>();
  const listed = (env.MW_MCP_ALLOWED_ORIGINS ?? "").split(",");
  for (const value of [env.MW_PUBLIC_WEB_URL, env.MW_PUBLIC_BACKEND_URL, ...listed]) {
    const origin = originOf(value);
    if (origin !== undefined) origins.add(origin);
  }
  return origins;
}

export type OriginVerdict =
  /** No `Origin` header: not a browser page's request. */
  | { kind: "absent" }
  /** An allowed origin, as the request spelled it. */
  | { kind: "allowed"; origin: string }
  /** A present `Origin` that is not allowed. */
  | { kind: "refused" };

/** Judge a request's `Origin` by exact comparison with the allowed set. */
export function judgeOrigin(req: Request, env: OriginEnv = process.env): OriginVerdict {
  const origin = req.headers.origin;
  if (origin === undefined) return { kind: "absent" };
  return allowedMcpOrigins(env).has(origin) ? { kind: "allowed", origin } : { kind: "refused" };
}

/** What a page may read off an answer besides the body. */
const EXPOSED_HEADERS = [
  "WWW-Authenticate",
  "Retry-After",
  "RateLimit-Limit",
  "RateLimit-Remaining",
  "RateLimit-Reset",
].join(", ");

/**
 * Mark every answer to a request from an allowed origin as readable by that
 * origin. Never `Access-Control-Allow-Credentials`: the entrances set no
 * cookie and read none, so a page has nothing ambient to send.
 */
export function allowOrigin(res: Response, origin: string): void {
  res.set("Access-Control-Allow-Origin", origin);
  res.set("Access-Control-Expose-Headers", EXPOSED_HEADERS);
  res.vary("Origin");
}

/** A list of header names as a browser sends it in `Access-Control-Request-Headers`. */
const HEADER_NAME_LIST = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+(?:\s*,\s*[A-Za-z0-9!#$%&'*+.^_`|~-]+)*$/;
const REQUESTED_HEADERS_MAX_LENGTH = 1024;

/** True for the request a browser sends ahead of a cross-origin call. */
export function isPreflight(req: Request): boolean {
  return (
    req.method === "OPTIONS" && typeof req.headers["access-control-request-method"] === "string"
  );
}

/**
 * Answer a preflight from an allowed origin: `204`, the two methods the
 * entrances take, and the headers the page asked to send. The asked headers
 * are echoed only when they are a plain list of header names; anything else
 * is left out, and the browser then refuses the call itself. No credential is
 * asked for: a browser sends none with a preflight.
 */
export function answerPreflight(req: Request, res: Response): void {
  const requested = req.headers["access-control-request-headers"];
  if (
    typeof requested === "string" &&
    requested.length <= REQUESTED_HEADERS_MAX_LENGTH &&
    HEADER_NAME_LIST.test(requested)
  ) {
    res.set("Access-Control-Allow-Headers", requested);
  }
  res.set("Access-Control-Allow-Methods", "POST");
  res.set("Access-Control-Max-Age", "600");
  res.status(204).end();
}
