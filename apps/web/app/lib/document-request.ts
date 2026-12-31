/**
 * The DOCUMENT a request stands for. A client-side navigation's loader fetch
 * (and a fetcher's submit) arrives as the single-fetch URL — the document path
 * plus `.data` (`/_.data` when the path ends in `/`), with `_routes` naming
 * the loaders to run — and `request.url` is the raw one. A redirect that
 * carries the path or the query across must drop both artifacts, or `.data`
 * and `?_routes=…` land in the address bar. This module is the ONE home of
 * the stripping rule: `restorableLocation` in `auth/return-to.server.ts` and
 * the onboarding gates in `shell.server.ts` call {@link documentPath} instead
 * of re-spelling it.
 */

const DATA_SUFFIX = ".data";
const ROOT_DATA_SUFFIX = "/_.data";

/**
 * Whether a pathname is a single-fetch data request rather than a document:
 * it ends in `.data`, spelled exactly as React Router reads it (case-sensitive,
 * so `/x.DATA` is an ordinary document path). The one predicate every caller
 * asks instead of re-spelling the suffix — `documentSearchParams` below,
 * `restorableDestination` and the returnTo validator in
 * `auth/return-to.server.ts`.
 */
export function isDataRequestPath(pathname: string): boolean {
  return pathname.endsWith(DATA_SUFFIX);
}

/**
 * The document path behind a single-fetch pathname, spelled like React
 * Router's own `getNormalizedPath`: a pathname ending in `/_.data` drops the
 * `_.data` (`/_.data` → `/`, `/org/_.data` → `/org/`), any other `.data`
 * pathname drops the `.data` (`/org.data` → `/org`), and a pathname without
 * `.data` is already the document (`/_` stays `/_`). The trailing slash is
 * what the client navigated to and route matching reads `/org/` as `/org`,
 * so it is kept rather than folded.
 */
export function documentPath(pathname: string): string {
  if (pathname.endsWith(ROOT_DATA_SUFFIX)) {
    return pathname.slice(0, -ROOT_DATA_SUFFIX.length + 1);
  }
  return isDataRequestPath(pathname) ? pathname.slice(0, -DATA_SUFFIX.length) : pathname;
}

/** The document's pathname: `/decisions.data` is `/decisions`, `/_.data` is `/`. */
export function documentPathname(request: Request): string {
  return documentPath(new URL(request.url).pathname);
}

/** The document's query: a data request's `_routes` is dropped, everything else is kept in order. */
export function documentSearchParams(request: Request): URLSearchParams {
  const url = new URL(request.url);
  const params = new URLSearchParams(url.searchParams);
  if (isDataRequestPath(url.pathname)) params.delete("_routes");
  return params;
}

/** `path` plus `params`, without a dangling `?`. */
export function withQuery(path: string, params: URLSearchParams): string {
  const query = params.toString();
  return query === "" ? path : `${path}?${query}`;
}
