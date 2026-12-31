import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";

/**
 * Endpoints that only count. The auth library counts a request by client
 * address in its router, and it keeps the endpoints behind these page
 * actions closed over HTTP, so a page action that calls the library
 * directly never enters the router. Each action first hands a request for
 * its endpoint here to the realm's router (`countPageAction`), and goes on
 * only when the router lets that request pass.
 *
 * An endpoint answers a `POST` with a fixed body. It reads no session and
 * no account and writes nothing. A request from outside spends the count of
 * its own address and gets nothing back.
 */

/** The sizes: `max` requests of one address in `window` seconds. */
const PAGE_ACTION_COUNT_RULES = {
  "change-password": { window: 10, max: 3 },
  "reset-password": { window: 10, max: 3 },
  "send-verification-email": { window: 60, max: 3 },
  "request-password-reset": { window: 60, max: 3 },
} as const;

export type CountedPageAction = keyof typeof PAGE_ACTION_COUNT_RULES;

/** The candidate realm's counted page actions. */
export const CANDIDATE_COUNTED_PAGE_ACTIONS = [
  "change-password",
  "reset-password",
  "send-verification-email",
  "request-password-reset",
] as const satisfies readonly CountedPageAction[];

/** The staff realm's: it has no reset by mail and no verification mail. */
export const STAFF_COUNTED_PAGE_ACTIONS = [
  "change-password",
] as const satisfies readonly CountedPageAction[];

/**
 * The endpoint's path inside a realm. It starts with none of the prefixes
 * the library has sizes for, so the size is the one named here.
 */
export function pageActionCountPath(action: CountedPageAction): string {
  return `/page-action/${action}`;
}

/** The fixed body an endpoint answers with. */
const PAGE_ACTION_COUNTED = { counted: true } as const;

/** Whether `body` is the fixed body of an endpoint that only counts. */
export function isPageActionCounted(body: unknown): boolean {
  return (
    typeof body === "object" && body !== null && (body as { counted?: unknown }).counted === true
  );
}

/** The plugin for one realm, with the page actions that realm has. */
export function pageActionCount(actions: readonly CountedPageAction[]): BetterAuthPlugin {
  return {
    id: "page-action-count",
    endpoints: Object.fromEntries(
      actions.map((action) => [
        pageActionCountPath(action),
        createAuthEndpoint(pageActionCountPath(action), { method: "POST" }, async (ctx) =>
          ctx.json(PAGE_ACTION_COUNTED),
        ),
      ]),
    ),
    rateLimit: actions.map((action) => ({
      pathMatcher: (path: string) => path === pageActionCountPath(action),
      ...PAGE_ACTION_COUNT_RULES[action],
    })),
  };
}
