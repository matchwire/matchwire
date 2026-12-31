import { useContext, useEffect, useRef } from "react";
import { UNSAFE_DataRouterContext, useRevalidator } from "react-router";
import { beginTimedReread, endTimedReread, type TimedRereadRouter } from "./timed-reread";

/**
 * A page that was handed a document, a URL or pasted text shows the source
 * as a row that the worker moves on its own: waiting, reading, read. No push
 * channel exists, so while a row is still waiting or being read the page
 * re-reads itself on a clock, and the drafts appear in its fields with the
 * row's new face.
 *
 * The page calls this, not the band that draws the rows: re-reading a page
 * is the page's business, and a page that draws the same band without
 * re-reading (the new-job page, whose rows cannot be pending) mounts no
 * clock.
 *
 * Nobody pressed anything, so each pass is marked as the clock's own
 * (`timed-reread.ts`): a pass cut off before the server's answer leaves the
 * page and everything typed into it as they are, and the next beat reads
 * again.
 *
 * The one re-read a band asks for itself answers its own send: a failed
 * row's retry that the server refused because the row had already moved on
 * or gone (another tab, another person of the company). The router does not
 * re-read after a refusal, so the band that sent reads the page once, the
 * way the review re-reads after a conflict, and marks the pass the same way.
 */

/** How often the page re-reads while a source is waiting or being read. */
export const IMPORT_POLL_INTERVAL_MS = 5_000;

/**
 * Re-read the page every {@link IMPORT_POLL_INTERVAL_MS} while `hasPending`.
 * A beat that finds a re-read still under way does nothing. The mark comes
 * down when the pass's own `revalidate()` settles — the router's settling,
 * not a render of it — and the clock stops with the last pending row.
 */
export function useImportPoll(hasPending: boolean): void {
  const revalidator = useRevalidator();
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  useEffect(() => {
    if (!hasPending) return;
    const timer = setInterval(() => {
      if (revalidator.state !== "idle") return;
      rereadMarked(revalidator, router);
    }, IMPORT_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [hasPending, revalidator, router]);
}

/**
 * Re-read the page once when `answer` — what a row's retry heard back — is a
 * new refusal from the server. A success is re-read by the router itself, and
 * a send the line cut off is said by the page's banner (D-248): its re-read
 * would most likely be cut off too. The pass is marked as the clock's, so a
 * re-read the line cuts off leaves the page as it is. What the re-read brings
 * answers the person: a row that moved on shows its state, which takes the
 * focus the pressed hand held, and starts the clock; a row that is gone
 * leaves, and the focus goes to the band's section (D-457). The re-read is
 * one a press asked for, yet it stays silent like the clock's when the line
 * cuts it off: the router's own failure would unmount the page and what was
 * typed into it, and the row still says what it last said.
 */
export function useRereadAfterRefusal(answer: unknown): void {
  const revalidator = useRevalidator();
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  // Every response decodes a fresh object: the same object is an answer already heard.
  const heard = useRef<unknown>(undefined);
  useEffect(() => {
    if (answer === heard.current) return;
    heard.current = answer;
    // A send the line cut off answers `{ transportFailed }`, with no `error` (`transport-failure.ts`).
    const isRefusal = typeof answer === "object" && answer !== null && "error" in answer;
    if (isRefusal) rereadMarked(revalidator, router);
  }, [answer, revalidator, router]);
}

/** One re-read of the page under the clock's mark, lowered when the router settles it. */
function rereadMarked(
  revalidator: ReturnType<typeof useRevalidator>,
  router: TimedRereadRouter | undefined,
): void {
  const pass = router === undefined ? null : beginTimedReread(router);
  const settle = () => {
    if (pass !== null) endTimedReread(pass);
  };
  void revalidator.revalidate().then(settle, settle);
}
