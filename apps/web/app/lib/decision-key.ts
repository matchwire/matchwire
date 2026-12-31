/**
 * The identity of one decision entry on a page — the React key of its card
 * and the key `useVanishingEntries` folds the fade on. A match card is its
 * ROW (`cardId` — `match_cards.id`, or the open `offered` row on a card a
 * company's proposal stood up), never its job: the undo of an answer
 * reopens the pair as a NEW row, and a new key mounts a fresh card instead
 * of reviving the instance the answer hid optimistically. A
 * matched candidate (the company's side) is its PAIR (job and
 * person): the candidate's interest moves the standing row from the card to
 * the interest row, and the card gains the line on the spot instead of
 * leaving and standing up again elsewhere. Every other kind is `kind:ref`,
 * whose ref already changes when the entry does. Shared by the home
 * sections and /decisions so both faces agree.
 */
export function decisionKey(entry: {
  kind: string;
  ref: string;
  cardId?: string;
  jobId?: unknown;
  subject?: unknown;
}): string {
  if (entry.kind === "match" && entry.cardId !== undefined) {
    return `${entry.kind}:${entry.cardId}`;
  }
  if (entry.kind === "matched" && typeof entry.jobId === "string") {
    const personId = personIdOf(entry.subject);
    if (personId !== null) return `${entry.kind}:${entry.jobId}:${personId}`;
  }
  return `${entry.kind}:${entry.ref}`;
}

/** The subject's person id when the subject carries one (the employer decisions' shape). */
function personIdOf(subject: unknown): string | null {
  if (typeof subject !== "object" || subject === null) return null;
  const personId = (subject as { personId?: unknown }).personId;
  return typeof personId === "string" ? personId : null;
}
