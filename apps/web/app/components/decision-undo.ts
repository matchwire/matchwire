/**
 * The decision-undo channel (docs/decisions/0138 rule 3): undo delivery is
 * independent of the issuing surface's lifetime. A toast's undo action fires
 * within the undo window, but the surface that raised it — a card
 * hidden optimistically, a closed panel, a revalidated list, a standalone
 * detail page that navigated back to the queue — may be long unmounted by
 * then, and a fetcher owned by an unmounted component never delivers. So
 * surfaces PUBLISH here (module-level, like `toast()` itself) and the one
 * resident `DecisionUndoSender` beside the root Toaster owns the fetcher.
 * Dependency-free on purpose: cards import this channel, and the sender
 * imports the cards' refusal vocabularies — never the reverse.
 */

/** Both realms' decide fields fit this shape (candidate values may repeat). */
export type DecisionUndoFields = Record<string, string | readonly string[]>;

export type DecisionUndoRequest = {
  /** Chooses the POST target (`/org/decisions` for staff, `/decisions` for the candidate), the refusal vocabulary and completion copy. */
  realm: "candidate" | "staff";
  /** The compensating `_action=decide` fields for the realm's decide path. */
  fields: DecisionUndoFields;
  /**
   * `terminal` marks a cancellation confirmed from history (D-139). Show only the
   * result title and offer no further undo.
   */
  report?: "terminal";
};

const EMPTY: readonly DecisionUndoRequest[] = [];
let queue: readonly DecisionUndoRequest[] = EMPTY;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Publish one undo request from anywhere; the resident sender delivers it. */
export function requestDecisionUndo(request: DecisionUndoRequest): void {
  queue = [...queue, request];
  emit();
}

/**
 * Take the oldest queued request (the sender's serial drain — decision
 * surfaces cannot realistically raise simultaneous undos, so one in-flight
 * request at a time is correctness, not a throughput concern).
 */
export function takeDecisionUndo(): DecisionUndoRequest | undefined {
  const [next, ...rest] = queue;
  if (next === undefined) return undefined;
  queue = rest.length === 0 ? EMPTY : rest;
  emit();
  return next;
}

export function subscribeDecisionUndo(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getDecisionUndoQueue(): readonly DecisionUndoRequest[] {
  return queue;
}

export function getServerDecisionUndoQueue(): readonly DecisionUndoRequest[] {
  return EMPTY;
}
