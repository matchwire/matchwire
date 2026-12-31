import { useContext, useEffect, useRef, useState } from "react";
import { UNSAFE_DataRouterContext, useRevalidator } from "react-router";
import { armDecisionAckRevalidation, disarmDecisionAckRevalidation } from "./selection-revalidate";
import { beginTimedReread, endTimedReread } from "./timed-reread";

/**
 * The match cards' disappearance (ADR-0235 §5): a card the
 * company passed on is gone from the read, and on the screen the person
 * happens to have open it fades out rather than vanishing between two
 * paints. Two parts, both the shelf's posture (`materials-shelf.tsx`): a
 * periodic re-read while the page is visible — no push channel exists, and
 * this design adds none — and a fold that keeps a card that just left the
 * loader's data on screen for one fade before dropping it.
 */

/** How often a visible page re-reads while match cards stand. */
export const MATCH_REFRESH_INTERVAL_MS = 15_000;
/** How long a card that left the read stays on screen, fading. */
export const MATCH_FADE_MS = 300;
/** Slack past the fade, so the drop timer fires once the fade is over. */
const MATCH_FADE_DROP_SLACK_MS = 20;

/** One entry on screen: standing, or leaving (gone from the read, fading out). */
export interface VanishingEntry<T> {
  entry: T;
  leaving: boolean;
}

/**
 * The pure fold: the current read's entries in their own order, then every
 * previously shown entry the read no longer carries, marked leaving —
 * unless it already left before `cutoff` (the fade is over) or was never
 * shown. A leaving entry keeps the position it had among the others only
 * when it still sits between them; a cheap append is enough for a fade.
 */
export function foldVanishing<T>(
  current: readonly T[],
  previous: readonly VanishingEntry<T>[],
  keyOf: (entry: T) => string,
  leftAt: ReadonlyMap<string, number>,
  now: number,
): VanishingEntry<T>[] {
  const currentKeys = new Set(current.map(keyOf));
  const standing: VanishingEntry<T>[] = current.map((entry) => ({ entry, leaving: false }));
  const leaving = previous.filter((item) => {
    const key = keyOf(item.entry);
    if (currentKeys.has(key)) return false;
    const left = leftAt.get(key);
    return left === undefined || now - left < MATCH_FADE_MS;
  });
  return [...standing, ...leaving.map((item) => ({ entry: item.entry, leaving: true }))];
}

/**
 * The screen-side hook: `entries` is the loader's current list; the result
 * carries each entry with its `leaving` face, and drops a leaving entry
 * {@link MATCH_FADE_MS} after it left. Keys are the caller's.
 */
export function useVanishingEntries<T>(
  entries: readonly T[],
  keyOf: (entry: T) => string,
): VanishingEntry<T>[] {
  const [shown, setShown] = useState<VanishingEntry<T>[]>(() =>
    entries.map((entry) => ({ entry, leaving: false })),
  );
  const leftAt = useRef(new Map<string, number>());
  useEffect(() => {
    const now = Date.now();
    setShown((previous) => {
      const currentKeys = new Set(entries.map(keyOf));
      for (const item of previous) {
        const key = keyOf(item.entry);
        if (!currentKeys.has(key) && !leftAt.current.has(key)) leftAt.current.set(key, now);
      }
      for (const key of [...leftAt.current.keys()]) {
        if (currentKeys.has(key)) leftAt.current.delete(key);
      }
      return settle(previous, foldVanishing(entries, previous, keyOf, leftAt.current, now));
    });
    // Drop the leaving entries once their fade is over.
    const timer = setTimeout(() => {
      setShown((previous) =>
        settle(previous, foldVanishing(entries, previous, keyOf, leftAt.current, Date.now())),
      );
    }, MATCH_FADE_MS + MATCH_FADE_DROP_SLACK_MS);
    return () => clearTimeout(timer);
  }, [entries, keyOf]);
  return shown;
}

/**
 * The previous state when the fold changed nothing (same entries, same
 * faces, same order), so a caller that hands the hook a fresh list or a
 * fresh key function per render settles instead of re-rendering forever —
 * React bails out on the identical state. Entry identity is the comparison,
 * so a card that a host hid against the entry it hid keeps that hide while
 * the fold hands the same object back. Exported for its own
 * test only.
 */
export function settle<T>(
  previous: VanishingEntry<T>[],
  next: VanishingEntry<T>[],
): VanishingEntry<T>[] {
  if (previous.length !== next.length) return next;
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index];
    const after = next[index];
    const hasChanged =
      before === undefined ||
      after === undefined ||
      before.entry !== after.entry ||
      before.leaving !== after.leaving;
    if (hasChanged) return next;
  }
  return previous;
}

/**
 * The poll-read ledger: which of the poll's reads is in flight, and the hand
 * that replaces it. A poll read that started before a decision's write and
 * lands AFTER the write's own re-read carries the list as it was before the
 * answer, and the router lets the later arrival win — `handleFetcherAction`
 * merges its data and moves on, while the in-flight revalidation completes
 * as a navigation and overwrites `loaderData` (react-router 8.3.1). So the
 * answered row comes back for up to one poll interval. The router's own
 * remedy is a second `revalidate()`: `startNavigation` aborts the pending
 * one, whose result is then dropped on `request.signal.aborted`, and only
 * the fresh read reaches the screen. The decision senders ask for that
 * replacement once their send settles, and only when the read they saw in
 * flight at the answer is STILL the one in flight — the usual order, where
 * the poll's read lands first, costs nothing. Module state, as the latch is:
 * the hook and the senders sit apart in the tree, and one host polls at a
 * time.
 */
let inFlightPollRead: number | null = null;
let pollReadSerial = 0;
let pollReadReplacer: (() => void) | null = null;

/** The serial of the poll read in flight right now, or `null` when none is. */
export function inFlightPollReadSerial(): number | null {
  return inFlightPollRead;
}

/**
 * Replace the poll read `serial` if it is still in flight: the polling host
 * arms the latch and revalidates again, which aborts that read and starts a
 * fresh one. A serial that already landed, or that belongs to a read started
 * after the caller looked, is left alone; with no polling host mounted this
 * is a no-op.
 */
export function replaceStalePollRead(serial: number): void {
  if (inFlightPollRead === null || inFlightPollRead !== serial) return;
  pollReadReplacer?.();
}

/**
 * Re-read the page every {@link MATCH_REFRESH_INTERVAL_MS} while `active`
 * and the document is visible — the shelf's poll, gated on visibility so a
 * background tab never re-reads. The decision queue vetoes an identical-URL
 * revalidation unless the ack-refresh latch is armed (the selection layer's
 * discipline, `selection-revalidate.ts`), so the poll arms it around its
 * own pass as the panel kernel does after an answer — under its own source,
 * which the panel's decision reads do not defer to: a company's
 * pass changed the list, and that read is a legitimate new serving
 * (ADR-0072) — the walk without one stays at zero loader runs. Every read
 * the poll starts is entered in the ledger above and struck when the
 * revalidator is back to idle; the replacement a sender asks for runs
 * through the same hand, under the same latch.
 *
 * The same hand raises the timed re-read's mark (`timed-reread.ts`) on the
 * router that runs the pass, so a route's `clientLoader` can tell this
 * pass's read from any other, and lowers it when the pass's own
 * `revalidate()` settles — the router's settling, not a render of it.
 */
export function useVisibleRefresh(active: boolean): void {
  const revalidator = useRevalidator();
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  // The serial this host issued last, so unmounting strikes its own entry.
  const issued = useRef<number | null>(null);
  const { revalidate } = revalidator;
  useEffect(() => {
    if (!active) return;
    const start = () => {
      armDecisionAckRevalidation("poll");
      const pass = router === undefined ? null : beginTimedReread(router);
      pollReadSerial += 1;
      issued.current = pollReadSerial;
      inFlightPollRead = pollReadSerial;
      const settle = () => {
        if (pass !== null) endTimedReread(pass);
      };
      void revalidate().then(settle, settle);
    };
    pollReadReplacer = start;
    return () => {
      if (pollReadReplacer === start) pollReadReplacer = null;
      if (issued.current !== null && inFlightPollRead === issued.current) inFlightPollRead = null;
    };
  }, [active, revalidate, router]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (revalidator.state !== "idle") return;
      pollReadReplacer?.();
    }, MATCH_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [active, revalidator]);
  useEffect(() => {
    // Struck on idle. When a stale read's landing and a send's settling fold
    // into ONE commit, the effect order decides: a card's sender is a child
    // of the polling host, so it asks for the replacement first and this
    // strikes the entry one beat early — the replacement read is out but
    // unlisted, and it still lands and settles the screen fresh. The
    // resident undo sender sits after the route in the root, so it asks
    // after the strike and gets no replacement: the row it brought back
    // waits for the next poll, as it does today. A send settling inside
    // that beat reads no entry and is unguarded for that read, as today.
    if (revalidator.state === "idle") {
      disarmDecisionAckRevalidation();
      inFlightPollRead = null;
    }
  }, [revalidator.state]);
}

/** The classes a card wears while leaving: the fade, honoured by reduced-motion as an instant drop. */
export const LEAVING_CLASSES =
  "pointer-events-none opacity-0 transition-opacity duration-300 motion-reduce:transition-none";
/** The classes a standing card wears, so the transition has a start face. */
export const STANDING_CLASSES =
  "opacity-100 transition-opacity duration-300 motion-reduce:transition-none";
