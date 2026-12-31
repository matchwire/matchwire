import type { RouteIntent } from "../slots/web";

/**
 * One route intent to put in a bundle: `[oneRouteIntent(result)]`. Its name is
 * always `test-ee-intent`; `handle` records what the route handed over in
 * `calls`, in call order, and resolves to `result` itself, so a test can pin
 * that the route's action returns exactly what the entry returned. `TArgs` and
 * `TResult` are those of the slot it is registered for.
 */
export function oneRouteIntent<TArgs, TResult>(
  result: TResult,
): RouteIntent<TArgs, TResult> & { readonly calls: readonly TArgs[] } {
  const calls: TArgs[] = [];
  return {
    intent: "test-ee-intent",
    handle: async (args) => {
      calls.push(args);
      return result;
    },
    calls,
  };
}
