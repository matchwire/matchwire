import type { NextFunction, Request, Response } from "express";
import { matchRoutes, type RouteObject, type ServerBuild } from "react-router";

/**
 * The access log the production server writes to stdout, one line per request
 * that reaches the app (static files answer before it).
 *
 * The line names the ROUTE the request matched — `/org/invite`,
 * `/api/auth/*`, `/search/:jobId` — never the URL: the hosting platform keeps
 * stdout for days, and the URL carries sign-in, invitation and password-reset
 * tokens in its path and query. The query string is not read at all, and no
 * path value is written: a request no route matches is written as `/*` when
 * the build has a catch-all and as `(unmatched)` otherwise.
 */

/** What is written for a request no route in the build matches. */
export const UNMATCHED = "(unmatched)";

type ManifestRoute = {
  id: string;
  parentId?: string;
  path?: string;
  index?: boolean;
  caseSensitive?: boolean;
};

type TreeNode = {
  id: string;
  path?: string;
  index?: boolean;
  caseSensitive?: boolean;
  children?: TreeNode[];
};

/**
 * Build React Router's route tree once from the server build's flat manifest
 * (`id` / `parentId` rows), so `matchRoutes` can be asked per request.
 */
export function routeTree(
  routes: ServerBuild["routes"] | Record<string, ManifestRoute>,
): RouteObject[] {
  const nodes = new Map<string, TreeNode>();
  for (const route of Object.values(routes)) {
    if (route === undefined) continue;
    nodes.set(route.id, {
      id: route.id,
      path: route.path,
      index: route.index,
      caseSensitive: route.caseSensitive,
    });
  }
  const roots: TreeNode[] = [];
  for (const route of Object.values(routes)) {
    if (route === undefined) continue;
    const node = nodes.get(route.id);
    if (node === undefined) continue;
    const parent = route.parentId === undefined ? undefined : nodes.get(route.parentId);
    if (parent === undefined) {
      roots.push(node);
      continue;
    }
    parent.children ??= [];
    parent.children.push(node);
  }
  // An index route carries no children by React Router's own typing; the
  // structural tree above never gives one any, so the cast only names that.
  return roots as RouteObject[];
}

/** React Router's own match for a request path, and the data request suffix taken off it. */
export interface RequestMatch {
  /** The matched branch, root first; null when no route in the tree answers the path. */
  matches: ReturnType<typeof matchRoutes>;
  suffix: "" | ".data" | "_.data";
}

/**
 * Match a request path against the tree, a data request as the route it reads:
 * `/search/42.data` is matched as `/search/42`, a trailing-slash data request
 * (`/foo/_.data`) as `/foo/`.
 */
export function matchRequest(tree: RouteObject[], pathname: string): RequestMatch {
  let path = pathname;
  let suffix: RequestMatch["suffix"] = "";
  if (path.endsWith("/_.data")) {
    path = path.slice(0, -"_.data".length);
    suffix = "_.data";
  } else if (path.endsWith(".data")) {
    path = path.slice(0, -".data".length);
    suffix = ".data";
  }
  // `matchRoutes` decodes the path and, when it cannot, warns with the path's
  // VALUE on stderr — the one thing this server's output must never do. Decode first.
  try {
    decodeURI(path);
  } catch {
    return { matches: null, suffix };
  }
  return { matches: matchRoutes(tree, path), suffix };
}

/**
 * The matched route's shape for a request path, with React Router's data
 * request suffix carried over: `/search/42.data` is written as
 * `/search/:jobId.data`; a trailing-slash data request (`/foo/_.data`) keeps
 * its `/_.data`.
 */
export function routeShape(tree: RouteObject[], pathname: string): string {
  const { matches, suffix } = matchRequest(tree, pathname);
  if (matches === null) return UNMATCHED;
  const segments = matches
    .map((match) => match.route.path)
    .filter((segment): segment is string => segment !== undefined && segment !== "");
  const shape = `/${segments.join("/")}`.replace(/\/{2,}/g, "/");
  if (suffix === "_.data") return shape.endsWith("/") ? `${shape}_.data` : `${shape}/_.data`;
  return `${shape}${suffix}`;
}

export interface AccessLogEntry {
  method: string;
  shape: string;
  /** `-` when the response closed before its head was sent. */
  status: number | "-";
  /** The `Content-Length` header's value, or `-` when the response had none. */
  contentLength: string | "-";
  elapsedMs: number;
}

/** The same columns, in the same order, as `morgan`'s `tiny` format. */
export function accessLogLine(entry: AccessLogEntry): string {
  return `${entry.method} ${entry.shape} ${entry.status} ${entry.contentLength} - ${entry.elapsedMs.toFixed(3)} ms`;
}

function headerValue(value: number | string | string[] | undefined): string {
  if (value === undefined) return "-";
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/**
 * Express middleware writing one access-log line per request, once, when the
 * response finishes or the connection closes — whichever comes first.
 */
export function accessLog(
  tree: RouteObject[],
  write: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = performance.now();
    let written = false;
    const done = () => {
      if (written) return;
      written = true;
      write(
        accessLogLine({
          method: req.method,
          shape: routeShape(tree, typeof req.path === "string" ? req.path : ""),
          status: res.headersSent ? res.statusCode : "-",
          contentLength: headerValue(res.getHeader("content-length")),
          elapsedMs: performance.now() - started,
        }),
      );
    };
    res.once("finish", done);
    res.once("close", done);
    next();
  };
}
