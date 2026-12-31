import type { Express } from "express";

/**
 * The app's top-level layers, read off express's own router: each layer's
 * function name, the path of the route it holds (if it is a route), and the
 * function itself. Fails loudly when express stops exposing the stack, so an
 * assertion built on the walk can never pass over nothing. Test support for
 * the walks that hold the route table to a rule — the owner of each path, the
 * parsers' seats, the classification of every path that takes a value.
 */
export interface TopLayer {
  readonly name: string;
  /** The path of the route this layer holds; `undefined` for middleware. */
  readonly route?: string;
  readonly handle: unknown;
  /** What express matches the request path against; `fast_slash` marks a mount on every path. */
  readonly regexp: RegExp & { fast_slash?: boolean };
  /**
   * The names of the values the layer's path takes, as express parsed them —
   * a `:name` segment by its name, a splat by its index — for a route and a
   * mounted middleware alike; empty for a path that takes none.
   */
  readonly keys: readonly string[];
  /** The function names of a route's own handlers, in order; empty for middleware. */
  readonly routeHandlers: readonly string[];
}

export function topLayers(app: Express): TopLayer[] {
  const stack = (app as unknown as { _router?: { stack?: unknown[] } })._router?.stack;
  if (!Array.isArray(stack) || stack.length === 0) {
    throw new Error("express no longer exposes app._router.stack — fix this walk");
  }
  return stack.map((entry) => {
    const layer = entry as {
      name?: string;
      handle?: { stack?: unknown[] };
      route?: { path?: string; stack?: Array<{ name?: string }> };
      regexp?: RegExp;
      keys?: Array<{ name?: string | number }>;
    };
    if (!(layer.regexp instanceof RegExp)) {
      throw new Error("an express layer no longer carries its regexp — fix this walk");
    }
    if (!Array.isArray(layer.keys)) {
      throw new Error("an express layer no longer carries its path keys — fix this walk");
    }
    if (layer.route !== undefined && typeof layer.route.path !== "string") {
      throw new Error("a route is mounted on something other than one path string — fix this walk");
    }
    if (Array.isArray(layer.handle?.stack)) {
      throw new Error("a Router is mounted in the app — this walk reads top-level routes only");
    }
    return {
      name: String(layer.name),
      route: layer.route?.path,
      handle: layer.handle,
      regexp: layer.regexp,
      keys: layer.keys.map((key) => String(key.name)),
      routeHandlers: (layer.route?.stack ?? []).map((handler) => String(handler.name)),
    };
  });
}
