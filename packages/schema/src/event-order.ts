/**
 * The shared fold event ordering.
 *
 * Every append-only event fold (`resolveConsentState`, `resolveInterestState`,
 * and `@matchwire/db`'s as-of filtering) picks winners with the SAME strict
 * total order so a permutation of the same events always resolves identically.
 * This module is that order's single implementation — never copy it.
 *
 * NOT covered on purpose: `verification.ts`'s two-key variant
 * (`verifiedAt`, then `id`) — `verifiedAt` is server-fixed so record time IS
 * event time there, an intentional semantic difference, not a missed dedup.
 */

/** The minimal structural shape the fold order compares (camelCase, `Date` fields). */
export interface FoldOrderedEvent {
  readonly occurredAt: Date;
  readonly createdAt: Date;
  readonly id: string;
}

/**
 * Deterministic, order-insensitive comparison: later `occurredAt` wins, then
 * `createdAt`, then `id` (lexicographic) — total, so folding a permutation of
 * the same events always resolves identically.
 */
export function isLaterEvent(a: FoldOrderedEvent, b: FoldOrderedEvent): boolean {
  if (a.occurredAt.getTime() !== b.occurredAt.getTime()) {
    return a.occurredAt.getTime() > b.occurredAt.getTime();
  }
  if (a.createdAt.getTime() !== b.createdAt.getTime()) {
    return a.createdAt.getTime() > b.createdAt.getTime();
  }
  return a.id > b.id;
}
