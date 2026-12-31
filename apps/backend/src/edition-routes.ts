import {
  getExtensionBundle,
  type HttpRouteAccess,
  type HttpRouteContribution,
  httpRouteBundleSlot,
} from "@matchwire/edition";
import type { ResolvedViewer } from "@matchwire/mcp";
import { API_SCOPE_WILDCARD, apiScopes } from "@matchwire/schema";
import type { Request, Response } from "express";
import { EDITION_RAW_BODY_MAX_BYTES } from "./body-limits";

/**
 * What the app calls a bundle route with. There is no `next`: a handler
 * answers the request itself, and one that throws or rejects is reported and
 * answered by the app. `caller` is who the credential resolved to on a
 * `bearer` route, and `undefined` on a `public` one.
 */
export type EditionRouteHandler = (
  req: Request,
  res: Response,
  caller: ResolvedViewer | undefined,
) => void | Promise<void>;

/** One route of the bundle as the app mounts it: each declaration read once, then checked. */
export interface EditionRoute {
  readonly method: HttpRouteContribution["method"];
  readonly path: string;
  readonly access: HttpRouteAccess;
  /** Present on a route that takes the request body unparsed, up to `limit` bytes. */
  readonly rawBody?: { readonly limit: number };
  readonly handler: EditionRouteHandler;
}

function refuse(detail: string): never {
  throw new Error(
    `HTTP route slot "${httpRouteBundleSlot.id}" ${detail} The bundle is refused whole: fix the ` +
      "EE module's registration.",
  );
}

function isFields(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ROUTE_METHODS: ReadonlySet<unknown> = new Set(["get", "post", "put", "patch", "delete"]);
const OAUTH_STORES: ReadonlySet<unknown> = new Set(["candidate", "employer", "both"]);

/**
 * `/`, then segments of lower-case letters, digits, `.`, `_` and `-` joined by
 * `/`. Express matches a route path without regard to case or a trailing
 * slash and reads `:`, `*`, `?`, `+` and parentheses as a pattern; inside this
 * form none of that applies, so two paths reach the same request only when
 * they are the same string. Exported for the tests that hold that claim
 * against a real router.
 */
export const EDITION_ROUTE_PATH_FORM = /^(?:\/[a-z0-9._-]+)+$/;

/**
 * The scopes this process grants, read once per bundle read and only when a
 * bearer route asks: the core ones and the ones the EE module's api-scopes
 * bundle added at boot (`apiScopes()` fixes the additions from its first read
 * on, so the empty bundle and an all-public one read it nowhere).
 */
function processScopes(): () => ReadonlySet<string> {
  let scopes: ReadonlySet<string> | undefined;
  return () => {
    scopes ??= new Set<string>(apiScopes());
    return scopes;
  };
}

/**
 * The access a route declares. A route that declares none is refused rather
 * than read as open: an omission must never become a route without a
 * credential check. The scope of a bearer route is one the process grants —
 * a core scope, or one the module's api-scopes bundle added in the same boot
 * — so a misspelt scope, or one the module forgot to add, stops the boot
 * instead of becoming a route only the wildcard key opens. The wildcard
 * itself is refused as a scope: required literally, it would be met by any
 * credential that lists it among others, where it grants nothing.
 */
function declaredAccess(
  access: unknown,
  named: string,
  scopes: () => ReadonlySet<string>,
): HttpRouteAccess {
  const { kind, scope, oauthStores } = isFields(access) ? access : {};
  if (kind === "public") return { kind };
  if (kind !== "bearer") {
    refuse(
      `carries a route that does not declare its access (${named}) — each route states ` +
        '`access: { kind: "public" }` or `access: { kind: "bearer", scope, oauthStores }`.',
    );
  }
  if (typeof scope !== "string" || scope === "" || scope === API_SCOPE_WILDCARD) {
    refuse(
      `carries a bearer route with a malformed \`access.scope\` (${named}) — \`access.scope\` ` +
        `is the scope a credential must hold: a non-empty string, and not the wildcard ` +
        `"${API_SCOPE_WILDCARD}", which is a grant and not a scope.`,
    );
  }
  if (!scopes().has(scope)) {
    refuse(
      `carries a bearer route that requires a scope this process does not have (${named}): ` +
        `"${scope}" — the scopes are the core ones and the ones the EE module's api-scopes ` +
        "bundle added at boot; a route requires one of them, spelt as the bundle spells it.",
    );
  }
  if (!OAUTH_STORES.has(oauthStores)) {
    refuse(
      `carries a bearer route with a malformed \`access.oauthStores\` (${named}) — ` +
        '`access.oauthStores` is "candidate", "employer" or "both".',
    );
  }
  return { kind, scope, oauthStores: oauthStores as "candidate" | "employer" | "both" };
}

/**
 * The raw-body limit a route declares, or `undefined` when it declares none.
 * The limit is a whole number of bytes from 1 to the ceiling the core gives
 * its own unauthenticated raw seats.
 */
function declaredRawLimit(rawBody: unknown, named: string): number | undefined {
  if (rawBody === undefined) return undefined;
  if (!isFields(rawBody)) {
    refuse(
      `carries a route with a malformed \`rawBody\` (${named}) — \`rawBody\`, when declared, ` +
        "is `{ limit }`.",
    );
  }
  const { limit } = rawBody;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > EDITION_RAW_BODY_MAX_BYTES
  ) {
    refuse(
      `carries a route with a malformed \`rawBody.limit\` (${named}) — \`rawBody.limit\` is a ` +
        `whole number of bytes from 1 to ${EDITION_RAW_BODY_MAX_BYTES}.`,
    );
  }
  return limit;
}

/**
 * One entry of the bundle, each declaration read once and checked in the
 * order a reader would fix them: that it is a route at all, then its method,
 * path and handler, then its access and its raw-body limit. `scopes` is the
 * process's scope set, read on the first bearer route.
 */
function checkedRoute(
  item: unknown,
  index: number,
  scopes: () => ReadonlySet<string>,
): EditionRoute {
  if (!isFields(item)) {
    refuse(`carries a malformed entry (item ${index}) — each entry is a route object.`);
  }
  const { method, path, handler, access, rawBody } = item;
  if (!ROUTE_METHODS.has(method)) {
    refuse(
      `carries a route whose method the app does not mount (item ${index}) — \`method\` is ` +
        '"get", "post", "put", "patch" or "delete", in lower case.',
    );
  }
  if (typeof path !== "string" || !EDITION_ROUTE_PATH_FORM.test(path)) {
    refuse(
      `carries a route with a malformed path (item ${index}, ${method}) — \`path\` is "/" ` +
        'followed by segments of lower-case letters, digits, ".", "_" and "-" joined by "/", ' +
        "with no trailing slash.",
    );
  }
  const named = `item ${index}, ${method} ${path}`;
  if (typeof handler !== "function") {
    refuse(`carries a route without a handler (${named}) — \`handler\` is a function.`);
  }
  const checkedAccess = declaredAccess(access, named, scopes);
  const rawLimit = declaredRawLimit(rawBody, named);
  return {
    method: method as EditionRoute["method"],
    path,
    access: checkedAccess,
    ...(rawLimit === undefined ? {} : { rawBody: { limit: rawLimit } }),
    handler: handler as EditionRouteHandler,
  };
}

/**
 * A path has one owner. The core owns each of its own paths and everything
 * under it, whatever the method: a bundle route beside a core route on the
 * same path would give one path two owners, and one under a core path would
 * sit behind whatever the core mounts on that prefix. The core mounts nothing
 * on a path prefix today (the MCP entrances' body parser sits inside their two
 * exact routes); the space under a core path stays the core's so that it can.
 * Inside the bundle, a method and path belong to one handler; the same path
 * under another method is a second route.
 */
function assertOwnPath(
  route: EditionRoute,
  index: number,
  corePaths: readonly string[],
  taken: Set<string>,
): void {
  const named = `item ${index}, ${route.method} ${route.path}`;
  const core = corePaths.includes(route.path)
    ? route.path
    : corePaths.find((path) => route.path.startsWith(`${path}/`));
  if (core !== undefined) {
    refuse(
      `carries a route on a path the core app owns (${named}) — "${core}" and every path ` +
        "under it belong to the core, whatever the method.",
    );
  }
  const key = `${route.method} ${route.path}`;
  if (taken.has(key)) {
    refuse(
      `carries the same route twice (${named}) — a method and path belong to exactly one handler.`,
    );
  }
  taken.add(key);
}

/**
 * The HTTP routes the loaded EE module adds, in registration order. Community,
 * an unregistered slot and the empty bundle all read as no routes. The whole
 * bundle is checked before any of it is returned, so `createApp` either mounts
 * every route or throws before it mounts one — a bearer route's scope included,
 * which is held against `apiScopes()`, so the check runs after the boot took
 * the module's additions in. `corePaths` is every path a core route answers;
 * the app passes its own list.
 */
export function editionRoutes(corePaths: readonly string[]): readonly EditionRoute[] {
  const bundle: readonly unknown[] = getExtensionBundle(httpRouteBundleSlot);
  const routes: EditionRoute[] = [];
  const taken = new Set<string>();
  const scopes = processScopes();
  // `entries()` visits holes too; `forEach` would skip a sparse slot unchecked.
  for (const [index, item] of bundle.entries()) {
    const route = checkedRoute(item, index, scopes);
    assertOwnPath(route, index, corePaths, taken);
    routes.push(route);
  }
  return routes;
}

/**
 * The one line the app logs when it has mounted a non-empty bundle, so an
 * operator reads off every route the module opened and which of them take no
 * credential.
 */
export function formatEditionRoutesLog(routes: readonly EditionRoute[]): string {
  const listed = routes.map(
    (route) => `${route.method.toUpperCase()} ${route.path} [${route.access.kind}]`,
  );
  return `edition routes: ${listed.join(", ")}`;
}
