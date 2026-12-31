/**
 * The reasons the writer's own files give a trial that stays pending, in the
 * order the job log prints them. The reason strings themselves are open: one
 * carries an error message after a colon, and the tracker adapters pass on
 * their own. The job log is public, so its line is built from these words and
 * a count, never from a reason as it arrived.
 */
export const PENDING_REASONS = [
  "restore-unread",
  "operation-in-progress",
  "unprocessed",
  "unconfirmed",
  "trial-unconfirmed",
  "settled-outcome-mismatch",
  "diagnosis-missing",
  "original-unreplayable",
  "diagnosis-stale",
  "ambiguous-pr-owner",
  "diagnosis-incomplete",
  "cause-unconfirmed",
  "pr-owner-changed",
  "existing-pr-owner",
] as const;

/** What a reason outside the list counts under: the cue to add it to the list. */
export const OTHER_REASON = "other";

export type PendingCounts = Partial<
  Record<(typeof PENDING_REASONS)[number] | typeof OTHER_REASON, number>
>;

/**
 * Counts pending trials by reason. A reason is read up to its first colon;
 * every key of the result comes from the list above or is `other`, in the
 * list's order with `other` last, and a word that did not occur is absent.
 */
export function pendingCounts(pending: readonly { reason: string }[]): PendingCounts {
  const tally = new Map<string, number>();
  for (const { reason } of pending) {
    const colon = reason.indexOf(":");
    const word = colon < 0 ? reason : reason.slice(0, colon);
    tally.set(word, (tally.get(word) ?? 0) + 1);
  }
  const counts: PendingCounts = {};
  let listed = 0;
  for (const word of PENDING_REASONS) {
    const count = tally.get(word);
    if (!count) continue;
    counts[word] = count;
    listed += count;
  }
  if (pending.length > listed) counts[OTHER_REASON] = pending.length - listed;
  return counts;
}
