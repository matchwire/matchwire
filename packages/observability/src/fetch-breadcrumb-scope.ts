/**
 * Puts the record of a `fetch` call (the SDK's breadcrumb) on the scope of the
 * request or job that made the call.
 *
 * Why the SDK's own choice is not that scope: it adds the record when the
 * response's headers arrive (`undici:request:headers`), on whatever isolation
 * scope is current at that moment — and that moment runs in the context of
 * the connection's socket, which is the context of the call that opened the
 * connection. Over a connection kept alive, every later call's record
 * therefore lands on the opener's scope: on another request's or job's event,
 * or on a scope whose request has already ended. A call through `node:http`
 * is recorded on its caller's scope already and passes through here untouched.
 *
 * What this does: `undici:request:create` is published inside the call, in
 * the caller's context, with the request object the SDK later hands to
 * `beforeBreadcrumb` as `hint.request`. The scope current at creation is
 * remembered under that object, and the returned hook moves the record there
 * when the scope current at arrival is a different one. The record is the
 * SDK's, added as it is: nothing here reads or rewrites it, so what an event
 * keeps of it is still the scrubber's rule (`./scrub.js`).
 *
 * Node only (`node:diagnostics_channel`) and no SDK import: the init passes
 * the SDK's scope accessor in, the way `./scrub-hooks.js` takes its client.
 * Nothing here throws: a subscriber that throws on a diagnostics channel
 * becomes an uncaught exception of the process, so a failure falls back to
 * the SDK's own placement of the record — on the opener's scope as well as
 * the caller's, if the caller's scope threw only after taking it.
 *
 * The record is added to the caller's scope directly, under the scope's own
 * default cap: an init that sets `maxBreadcrumbs`, or listens to the client's
 * `beforeAddBreadcrumb`, needs this hook changed to carry it. Neither server
 * init does.
 */
import { subscribe } from "node:diagnostics_channel";

/** The channel undici publishes on as a request is created, in the caller's context. */
export const FETCH_REQUEST_CREATED = "undici:request:create";

/** The part of an SDK scope this reads: somewhere a record can be added. */
export interface BreadcrumbScope {
  addBreadcrumb(breadcrumb: object): unknown;
}

export interface FetchBreadcrumbScopeOptions {
  /** The isolation scope current right now: `() => Sentry.getIsolationScope()`. */
  isolationScope: () => BreadcrumbScope;
}

/** For `Sentry.init({ beforeBreadcrumb })`: the record to add where the SDK would, or `null` once it is added elsewhere. */
export type FetchBreadcrumbHook = <B extends object>(
  breadcrumb: B,
  hint?: { request?: unknown },
) => B | null;

/**
 * Subscribes to request creation and returns the hook for one init. Call it
 * once per init, where the client is made: every call adds a subscriber that
 * lives as long as the process.
 */
export function fetchBreadcrumbScope(options: FetchBreadcrumbScopeOptions): FetchBreadcrumbHook {
  // Request object → the scope that was current when the call was made. Weak:
  // a row goes when undici drops the request.
  const callers = new WeakMap<object, BreadcrumbScope>();

  subscribe(FETCH_REQUEST_CREATED, (message) => {
    try {
      // A message without a request object is refused by the map itself.
      callers.set((message as { request: object }).request, options.isolationScope());
    } catch {
      // Unremembered: the record stays where the SDK puts it.
    }
  });

  return (breadcrumb, hint) => {
    try {
      // Anything but a request seen at creation — another transport's
      // request, a string, no hint at all — is in no row.
      const caller = callers.get(hint?.request as object);
      if (caller === undefined || caller === options.isolationScope()) return breadcrumb;
      caller.addBreadcrumb(breadcrumb);
      return null;
    } catch {
      return breadcrumb;
    }
  };
}
