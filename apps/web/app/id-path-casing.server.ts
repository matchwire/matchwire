/**
 * One spelling for every id a URL's path carries. A uuid is the same id in
 * either case: Postgres reads both and hands back lower case. A route that
 * compared the address's spelling with a row's as strings would tell the same
 * id apart from itself — a pool that is "not found", a board with no rows, a
 * closed job drawn open. So a request whose path holds a uuid written with a
 * capital is sent to the lower-case address before any loader or action runs,
 * and no route ever reads an upper-case id from its path. A uuid written with
 * a percent escape is sent to its plain lower-case spelling the same way.
 *
 * Decided by shape alone, so a new route is covered without registering
 * anything: a path segment that is a uuid from end to end. A uuid inside a
 * longer segment (`<key>.txt`, a sitemap page's `<id>.xml`) is another name
 * and is left as written. The query is never rewritten — it also carries
 * values other services hand back (a callback's `code` and `state`), and a
 * form's fields are not rewritten either: both reach a route as written.
 */
import { UUID_PATTERN } from "@matchwire/schema";
import { redirect } from "react-router";

/** A path segment as the router will read it; `null` for an escape that does not decode. */
function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * The same path with every uuid segment in lower case, or `null` when it is
 * already so spelled. A segment is read the way the router reads a parameter,
 * escapes resolved, so `%41…` is no way around; every other segment is
 * returned byte for byte. The result never begins with two slashes: a browser
 * would read such a `Location` as another host.
 */
export function lowerCaseIdPath(pathname: string): string | null {
  let changed = false;
  const segments = pathname.split("/").map((segment) => {
    const id = decoded(segment);
    if (id === null || !UUID_PATTERN.test(id)) return segment;
    const lower = id.toLowerCase();
    if (lower !== segment) changed = true;
    return lower;
  });
  return changed ? segments.join("/").replace(/^\/{2,}/, "/") : null;
}

/** The framework's own parameter on a data request; never part of the page's address. */
const DATA_ROUTES_PARAM = "_routes";

/** The request's query as written, less the framework's own parameter. */
function pageSearch(search: string): string {
  const kept = search
    .slice(1)
    .split("&")
    .filter((pair) => pair !== "" && decoded(pair.split("=")[0] ?? "") !== DATA_ROUTES_PARAM);
  return kept.length === 0 ? "" : `?${kept.join("&")}`;
}

/** What the gate reads of a request: React Router's middleware arguments, narrowed. */
interface IdPathCasingArgs {
  request: Request;
  /** The page's address as the framework normalised it: a data request's `.data` suffix is gone. */
  url: URL;
}

/**
 * Root server middleware, after the gates that refuse a request whatever its
 * spelling and before anything of the app runs. Returning `undefined`
 * continues the chain; returning a `Response` short-circuits it.
 *
 * 308 keeps the method and the body, so a form posted to an upper-case
 * address is posted again, whole, to the lower-case one. A data request (the
 * client router's own fetch) is answered through the framework's redirect:
 * the request itself runs no loader and no action, and the client router
 * moves to the lower-case page — submitting the form again there when the
 * request was a submission, as a browser does on 308. The upper-case address
 * was never an entry of the client's history, so the move is an ordinary one:
 * Back returns to the page the person came from.
 */
export function idPathCasing({ request, url }: IdPathCasingArgs): Response | undefined {
  const path = lowerCaseIdPath(url.pathname);
  if (path === null) return undefined;
  const raw = new URL(request.url);
  // A document request keeps its query byte for byte; a data request's is the page's, as written.
  const search = raw.pathname === url.pathname ? raw.search : pageSearch(raw.search);
  return redirect(`${path}${search}`, 308);
}
