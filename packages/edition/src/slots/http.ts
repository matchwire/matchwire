import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";

/**
 * How the host treats a request before the route's handler runs. Every route
 * states it: there is no default, and the host refuses a route that leaves it
 * out.
 *
 * `public` routes run with no credential check and no rate limit — the
 * handler authenticates the request itself (a signed notification) or serves
 * something anyone may read.
 *
 * `bearer` routes are the host's to guard, the way it guards its own: the
 * rate limit, then the `Authorization: Bearer` credential, then `scope`, then
 * the seat of the person an employer credential is bound to. The handler runs
 * only for a credential that holds the scope and whose person, when it has
 * one, is a member or an admin of the organization today, and receives who it
 * resolved to. The host reads the request body only after those checks, so
 * a caller whom they stop gets their answer whatever the body. `oauthStores`
 * names which realm's OAuth tokens the route accepts beside API keys.
 */
export type HttpRouteAccess =
  | { readonly kind: "public" }
  | {
      readonly kind: "bearer";
      readonly scope: string;
      readonly oauthStores: "candidate" | "employer" | "both";
    };

/** One HTTP route an EE module adds to the backend's HTTP app. */
export interface HttpRouteContribution {
  /** Lower case. `get` also answers `HEAD`, as it does for every route. */
  readonly method: "get" | "post" | "put" | "patch" | "delete";
  /**
   * A fixed path: `/`, then lower-case segments of letters, digits, `.`, `_`
   * and `-` joined by `/`. No pattern, no parameter, no trailing slash.
   */
  readonly path: string;
  readonly access: HttpRouteAccess;
  /**
   * Declared by a route that reads the request body unparsed, such as one
   * that verifies a signature over it: `req.body` is then a `Buffer` of the
   * body, whatever its `Content-Type`, and a body over `limit` bytes is
   * refused before the handler runs. A compressed body (`Content-Encoding:
   * gzip` or `deflate`) is inflated first, and `limit` counts the inflated
   * bytes; one that does not decompress is refused before the handler runs
   * as `400` `malformed_body`. An empty body is an empty `Buffer`; a request that declares no
   * body at all (no `Content-Length`, no `Transfer-Encoding`) leaves
   * `req.body` as `{}`. Left out, `req.body` is the parsed JSON under the
   * host's limit for a JSON route. A request that declares a body (a
   * `Transfer-Encoding` header, or a `Content-Length` above zero) under a `Content-Type` other
   * than `application/json`, or under none, is then answered `415` before
   * the handler runs,
   * and one that declares no body reaches it with `req.body` as `{}`.
   */
  readonly rawBody?: { readonly limit: number };
  /**
   * `(req, res, caller) => void | Promise<void>`. `unknown` on purpose: `req`
   * and `res` are Express's types, and this package does not depend on
   * Express. The module writes the handler against the host's handler type,
   * and the backend reads it back as one when it assembles the app.
   */
  readonly handler: unknown;
}

/**
 * The HTTP routes a loaded EE module adds. Unregistered or empty (community,
 * or a module that adds none): the app serves the core routes only, and a
 * path the bundle would have carried is a path that never existed. The reader
 * is `editionRoutes()` in the backend, not a function here, for the same
 * dependency reason as the `handler` type.
 */
export const httpRouteBundleSlot: ExtensionBundleSlot<HttpRouteContribution> =
  declareExtensionSlot("http-routes");
