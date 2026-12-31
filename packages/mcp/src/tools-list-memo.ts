import type { ListToolsResult, McpServer } from "@modelcontextprotocol/server";

/**
 * In-process memoization of the SDK's `tools/list` handler.
 *
 * The SDK's handler re-converts every registered tool's zod input/output schema
 * to JSON Schema on EVERY `tools/list` call — milliseconds of server work,
 * growing with the registry — and caches nothing.
 *
 * The payload is NOT viewer-independent: it is a function of the inputs
 * `createMcpServer` composes the surface from. The edition is one of them and
 * is a process constant fixed at boot (ADR-0131). The other three vary per
 * instance: the caller's credential REALM (ADR-0170); whether the credential
 * is BOUND to a person, because a bound connection is not listed the person
 * field that the server fills (`listed-surface.ts`); and on the employer realm
 * the SEAT the connection is shown by (`seat-surface.ts`) — a person in the
 * evaluator seat is listed the tools that seat can call and no others. So the
 * memo is keyed by all three — one warm slot per {@link ToolsListSurface}
 * ({@link defaultToolsListCaches}), never one slot for the whole process — and
 * a listing computed under one surface can never be handed to another. What
 * stays out of the key is everything the listing genuinely does not depend
 * on: which person a credential is bound to, and scope and persona
 * enforcement, which live in the call-time wrapper (`tool.ts`), never in the
 * listing. So every per-request HTTP server instance of a given surface
 * shares that surface's slot.
 *
 * The memo is a middleware around that handler, installed with the SDK's
 * `use()`. The SDK marks `use()` as experimental; the exact version in the
 * catalog and the type check catch a change of it.
 */

/**
 * The listings this process serves: each face as a connection bound to a
 * person is shown it, each face as a connection bound to nobody is shown it,
 * and the employer face as the evaluator seat is shown it. The evaluator seat
 * exists only for a bound connection.
 */
export type ToolsListSurface =
  | "candidate"
  | "candidateUnbound"
  | "employer"
  | "employerUnbound"
  | "employerEvaluator";

/** The tools of one listing. */
export type ListedTools = ListToolsResult["tools"];

/**
 * One surface's single-slot promise cache. The module-level
 * {@link defaultToolsListCaches} serves production; tests inject their own
 * instance to isolate counting/rejection scenarios.
 */
export interface ToolsListCache {
  promise?: Promise<ListToolsResult>;
}

/**
 * The process-wide production caches — one slot per surface, exported as a
 * test seam. A `Record` over the closed {@link ToolsListSurface} union rather
 * than a lazily-filled `Map`: a new surface has to name its slot here or the
 * object literal does not compile, so the key can never silently fall back to
 * a shared slot.
 */
export const defaultToolsListCaches: Record<ToolsListSurface, ToolsListCache> = {
  candidate: {},
  candidateUnbound: {},
  employer: {},
  employerUnbound: {},
  employerEvaluator: {},
};

/** Test seam: drop EVERY surface's warm process-wide cache. */
export function resetToolsListCache(): void {
  for (const cache of Object.values(defaultToolsListCaches)) {
    cache.promise = undefined;
  }
}

/**
 * Wrap the SDK's `tools/list` handler in a memoizing middleware.
 *
 * - Cold cache: the ORIGINAL handler runs and its promise is cached before it
 *   settles, so concurrent first calls share one conversion.
 * - Warm cache: the cached promise is returned as-is; byte-identical responses
 *   are guaranteed by construction because it is the same object.
 * - A rejected first call evicts itself so the next call retries.
 * - A stored listing answers before the SDK reads the request's parameters, so
 *   a malformed `cursor` is refused only while the slot is empty. The listing
 *   has one page, and no cursor selects another.
 *
 * `cache` is REQUIRED and has no default: the slot is part of the caller's
 * decision about what this listing is a function of, and a default would be
 * the one process-wide slot this module exists to avoid.
 *
 * `shape` turns the SDK's listing into the one this surface is shown
 * (`listed-surface.ts`), before the result is cached — the slot holds the
 * shaped listing, so the caller pairs a shape with a slot of its own.
 * Registration is untouched: a name or a field the listing leaves out is
 * still registered and still answers a call.
 */
export function memoizeToolsList(
  server: McpServer,
  cache: ToolsListCache,
  shape?: (tools: ListedTools) => ListedTools,
): void {
  server.server.use("tools/list", (request, ctx, next) => {
    if (!cache.promise) {
      const attempt: Promise<ListToolsResult> = Promise.resolve(next(request, ctx)).then(
        (result) => {
          const listing = result as ListToolsResult;
          return shape === undefined ? listing : { ...listing, tools: shape(listing.tools) };
        },
        (error: unknown) => {
          // Never leave a rejection in the cache: evict only if we
          // are still the cached attempt) and let the next call retry.
          if (cache.promise === attempt) {
            cache.promise = undefined;
          }
          throw error;
        },
      );
      cache.promise = attempt;
    }
    return cache.promise;
  });
}
