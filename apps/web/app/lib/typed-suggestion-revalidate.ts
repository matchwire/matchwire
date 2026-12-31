import type { ShouldRevalidateFunction } from "react-router";

/**
 * The typed-suggestion routes' revalidation discipline: a suggestion list is
 * the answer to the text a person typed — a field's query, or the posting
 * title the brief editor reads occupation candidates for — so the reader's
 * own `fetcher.load` is its only read. The router asks this for a read that
 * already holds an answer — after a write on the page, on a clock's pass, on
 * a move — and the answer is always "no": nothing a page writes changes what
 * its own typed text suggests, and a failed read is not re-read behind the
 * person's back (D-295).
 *
 * The router does not ask for a read with no answer yet. One still in flight
 * when a write or a pass begins is cancelled and issued again unasked, and
 * so is a first read; typed text therefore always gets its answer.
 */
export const shouldRevalidateTypedSuggestions: ShouldRevalidateFunction = () => false;
