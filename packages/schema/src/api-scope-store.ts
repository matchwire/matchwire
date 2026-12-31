import { additionStore } from "./addition-store";

/**
 * The API scopes added beside the core ones, kept in the shared cell of
 * ./addition-store.ts under this vocabulary's own key: put once, at boot, and
 * fixed from the first read on. The mint validator resolves the composed list
 * once, and the web app's authorization servers are configured once with the
 * list they read then, so a scope arriving later would be mintable as a key
 * and unknown to a consent.
 *
 * This file holds the store and nothing about what an addition means; the
 * checks that make an entry valid live with the vocabulary in ./api-scope.ts.
 */

/** One side's consent-screen line, keyed by locale. */
export type StoredApiScopeConsentCopy = Readonly<Record<string, string>>;

/** One added scope, as kept: every field already checked and in a fixed order. */
export interface StoredApiScopeAddition {
  readonly scope: string;
  readonly consent: {
    readonly candidate?: StoredApiScopeConsentCopy;
    readonly employer?: StoredApiScopeConsentCopy;
  };
}

const store = additionStore<StoredApiScopeAddition>(
  Symbol.for("matchwire.schema.api-scopes.v1"),
  ({ scope, consent }) =>
    Object.freeze({
      scope,
      consent: Object.freeze({
        ...(consent.candidate === undefined
          ? {}
          : { candidate: Object.freeze({ ...consent.candidate }) }),
        ...(consent.employer === undefined
          ? {}
          : { employer: Object.freeze({ ...consent.employer }) }),
      }),
    }),
  "The API scopes were already read in this process, so the scopes added beside the core " +
    "ones can no longer change: the mint validator and the authorization servers keep the " +
    "list they first resolved. Add them once, at boot, before anything validates or lists a scope.",
);

/** The additions, and from this call on they are fixed. */
export function readApiScopeAdditions(): readonly StoredApiScopeAddition[] {
  return store.read();
}

/** Whether anything has read the composed vocabulary in this process yet. */
export function apiScopeAdditionsWereRead(): boolean {
  return store.wasRead();
}

/**
 * Put the additions. Before the first read they replace what was there; after
 * it, the same additions again change nothing and different ones throw.
 */
export function putApiScopeAdditions(additions: readonly StoredApiScopeAddition[]): void {
  store.put(additions);
}
