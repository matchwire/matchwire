import { deploymentNoindex } from "./deployment-indexing";
import {
  FAVICON_DEFAULT_CACHE_CONTROL,
  FAVICON_FETCHED_CACHE_CONTROL,
  FAVICON_PATH,
} from "./favicon.server";
import { isRestCatalogPath, REST_CATALOG_CACHE_CONTROL } from "./i18n/entrance";
import { isPublicIndexingPath } from "./indexing";

function noindexHeaders(response: Response) {
  const headers = new Headers(response.headers);
  headers.append("X-Robots-Tag", "noindex");
  return headers;
}

/**
 * The answers that keep the caching their own route declared. Each is named by its path and by the
 * values that route declares, so a route keeps only its own declaration and a new route keeps nothing
 * until it is written here.
 */
const OWN_CACHING: readonly {
  isPath: (pathname: string) => boolean;
  declared: readonly string[];
}[] = [
  // Public copy, the same for every visitor; the address names the content.
  { isPath: isRestCatalogPath, declared: [REST_CATALOG_CACHE_CONTROL] },
  // A link row's icon, answered only to a signed-in person and kept by that person's browser.
  {
    isPath: (pathname) => pathname === FAVICON_PATH,
    declared: [FAVICON_FETCHED_CACHE_CONTROL, FAVICON_DEFAULT_CACHE_CONTROL],
  },
];

function names(value: string | null, name: string) {
  return (value ?? "").split(",").some((part) => part.trim().toLowerCase() === name);
}

/**
 * Whether the answer is its route's own successful one: that route's path and declaration, a GET, a
 * 200, no cookie — so a gate answering 200 at the same path stays private. A declaration that is not
 * `public` belongs to whoever asked, so it also has to name `Vary: Cookie`: the browser then reuses it
 * only while it sends the cookies it asked with, which a sign-out or another sign-in there changes.
 */
function keepsOwnCaching(request: Request, response: Response) {
  const pathname = new URL(request.url).pathname;
  const declared = response.headers.get("Cache-Control");
  const isOwnDeclaration =
    declared !== null &&
    OWN_CACHING.some((own) => own.isPath(pathname) && own.declared.includes(declared));
  return (
    isOwnDeclaration &&
    request.method === "GET" &&
    response.status === 200 &&
    !response.headers.has("Set-Cookie") &&
    (names(declared, "public") || names(response.headers.get("Vary"), "cookie"))
  );
}

function setCacheControl(
  request: Request,
  response: Response,
  headers: Headers,
  isPrivate: boolean,
) {
  if (!keepsOwnCaching(request, response)) {
    headers.set("Cache-Control", isPrivate ? "private, no-store" : "no-store");
  }
}

/** Outermost middleware also sees early gates and framework-rendered errors. */
export async function indexingPolicy(
  { request }: { request: Request },
  next: () => Promise<Response>,
): Promise<Response> {
  const response = await next();
  const isPrivate =
    !isPublicIndexingPath(new URL(request.url).pathname) ||
    !["GET", "HEAD"].includes(request.method);
  if (!isPrivate && response.status < 400 && !deploymentNoindex(process.env)) return response;
  // Copy headers: redirect and upstream Response headers may be immutable.
  // Forward the original stream without consuming it or dropping cookies.
  const headers = noindexHeaders(response);
  setCacheControl(request, response, headers, isPrivate);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
