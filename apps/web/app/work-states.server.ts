import { getDb, progressStatesFor } from "@matchwire/db";
import {
  type DisclosureContext,
  type ProgressWorkState,
  topProgressWorkState,
} from "@matchwire/schema";

/**
 * Server-side work-state chip access (ADR-0077): the bulk progress read over
 * the DISPLAYED rows only (the `loadEvaluationBadges` shape — bounded, one
 * statement), resolved to each row's ONE most-advanced progress state. Derived
 * working state: no read here logs an impression or publishes anything.
 */

/**
 * Loader-serializable chip lookup: person id → the most advanced progress state (absent =
 * no chip). `viewer` is the staff session's person — the chips derive only from threads
 * whose job that viewer can see (ADR-0149).
 */
export async function loadProgressChips(
  context: DisclosureContext,
  personIds: string[],
  viewer: { personId: string | null },
): Promise<Record<string, ProgressWorkState>> {
  const states = await progressStatesFor(getDb(), context, personIds, viewer);
  return Object.fromEntries(
    [...states].flatMap(([personId, flags]) => {
      const top = topProgressWorkState(flags);
      return top === null ? [] : [[personId, top] as const];
    }),
  );
}
