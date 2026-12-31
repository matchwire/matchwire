import { holdsSecretSegment, stripUrls } from "@matchwire/observability/scrub";
import type { RequestHandler } from "express";

/**
 * A path that carries a secret segment is answered only under the spelling
 * that names it.
 *
 * The app's handler is given a URL the parser has already resolved: dot
 * segments are gone, written as `.` or as `%2e`, and a `\` has become a `/`,
 * so `/api/auth/reset-password/x/../<token>` reaches the endpoint of
 * `/api/auth/reset-password/<token>`. The URL on an error-monitoring event is
 * the target as it was sent, and the scrubber replaces the secret segment of
 * a path spelled as the parser leaves it — its reading cannot be held equal
 * to the parser's for every other spelling. So a request whose target
 * resolves to a path with a secret segment without being spelled as that
 * path is answered here, 404 with no body, and never reaches the app. One
 * resolved path the scrubber still does not read whole: a `'` ends a URL for
 * it and not for the parser, so a secret segment that holds one is replaced
 * up to the quote only. That request is refused the same way. Which paths
 * carry a secret is the scrubber's own list, read through the scrubber: this
 * file names none. A query is no part of the spelling, a target that does
 * not parse passes, and so does every request whose resolved path carries no
 * secret.
 */

/** The path the app's handler would be given for this request target, or `undefined` when it does not parse. */
function resolvedPathname(target: string): string | undefined {
  try {
    return new URL(`http://h.invalid${target}`).pathname;
  } catch {
    return undefined;
  }
}

/**
 * Whether `target` resolves to a path with a secret segment that it does not
 * spell, or that the scrubber, reading it as a URL, leaves a secret segment
 * in.
 */
export function hidesSecretPath(target: string): boolean {
  const pathname = resolvedPathname(target);
  if (pathname === undefined || !holdsSecretSegment(pathname)) return false;
  const query = target.indexOf("?");
  if ((query === -1 ? target : target.slice(0, query)) !== pathname) return true;
  return holdsSecretSegment(stripUrls(pathname));
}

/** Express middleware: the 404 for {@link hidesSecretPath}, private and out of every index like the app's own. */
export function secretPathAsSpelled(): RequestHandler {
  return (req, res, next) => {
    if (!hidesSecretPath(req.originalUrl)) {
      next();
      return;
    }
    res.status(404);
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Cache-Control", "private, no-store");
    res.end();
  };
}
