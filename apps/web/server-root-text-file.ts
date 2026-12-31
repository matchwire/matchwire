import type { RequestHandler } from "express";

/**
 * A root `<name>.txt` the app answers is answered only under the spelling
 * that names it. (A static file is served before this and is not held to it.)
 *
 * The app's handler is given a URL the parser has already resolved: dot
 * segments are gone and a `\` has become a `/`, so `/a/../<name>.txt` and
 * `/.\<name>.txt` would reach the route of `/<name>.txt`. One such file is the
 * host's IndexNow key file, whose name is the key: every record of a request
 * — the access log's shape, the URL on an error-monitoring event — reads the
 * target as it was sent, and only the plain spelling is one they are all
 * known to replace. So a request whose target resolves to a root `<name>.txt`
 * without being spelled as one is answered here, 404 with no body, and never
 * reaches the app. A query is no part of the spelling. Every other request
 * passes untouched.
 */

/** A root `<name>.txt` as the URL parser leaves a path. */
const ROOT_TEXT_FILE = /^\/[^/]+\.txt$/i;

/** The path the app's handler would be given for this request target, or `undefined` when it does not parse. */
function resolvedPathname(target: string): string | undefined {
  try {
    return new URL(`http://h.invalid${target}`).pathname;
  } catch {
    return undefined;
  }
}

/** Whether `target` resolves to a root `<name>.txt` it does not spell. */
export function hidesRootTextFile(target: string): boolean {
  const pathname = resolvedPathname(target);
  if (pathname === undefined || !ROOT_TEXT_FILE.test(pathname)) return false;
  const query = target.indexOf("?");
  return (query === -1 ? target : target.slice(0, query)) !== pathname;
}

/** Express middleware: the 404 for {@link hidesRootTextFile}, private and out of every index like the app's own. */
export function rootTextFileAsSpelled(): RequestHandler {
  return (req, res, next) => {
    if (!hidesRootTextFile(req.originalUrl)) {
      next();
      return;
    }
    res.status(404);
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Cache-Control", "private, no-store");
    res.end();
  };
}
