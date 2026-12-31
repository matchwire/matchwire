/**
 * The mark a clock raises around its own pass over the page (the match
 * cards' 15-second poll, the 5-second poll while an imported source is
 * processing), and the router that runs the pass. Two readers judge a read
 * that failed against it, each from the router's own state at that moment:
 * the page's own loader (`timed-reread.ts`), and the guard of a read a part
 * of the page holds (`guardRead`, `transport-failure.ts`) — the router
 * re-reads every such part in the same pass. Kept apart from both so
 * neither has to import the other for it.
 */

/** A page's address: the part of a location, or of a URL, that names what a loader reads. */
export interface Page {
  pathname: string;
  search: string;
}

/** What is read of the router: the data router's own state, as `UNSAFE_DataRouterContext` hands it out. */
export interface TimedRereadRouter {
  readonly state: {
    readonly location: Page;
    readonly navigation: { readonly state: string };
    readonly revalidation: string;
    readonly matches: readonly { readonly route: { readonly id: string } }[];
    readonly loaderData: Readonly<Record<string, unknown>>;
  };
}

/** One clock-started pass: the handle that lowers the mark it raised, and no later one. */
export interface TimedReread {
  readonly router: TimedRereadRouter;
}

/** The clock-started pass under way, or `null`. */
let timed: TimedReread | null = null;

/** The clock-started pass under way, or `null`. */
export function timedReread(): TimedReread | null {
  return timed;
}

/** Raise the mark right before the clock's `revalidate()`, on the router that runs it. */
export function beginTimedReread(router: TimedRereadRouter): TimedReread {
  timed = { router };
  return timed;
}

/**
 * Lower the mark `pass` raised, once its `revalidate()` has settled. A pass
 * that was replaced by a later one lowers nothing: the mark is the later
 * pass's. Without an argument the mark comes down whoever raised it.
 */
export function endTimedReread(pass?: TimedReread): void {
  if (pass === undefined || timed === pass) timed = null;
}

/**
 * Whether a clock-started pass is marked right now. For a layout's
 * `shouldRevalidate` that has nothing a clock's pass could bring it: the
 * router asks which routes a pass reads inside the `revalidate()` the mark
 * was raised for, so a layout that answers "no" here is left out of that
 * pass and of nothing else.
 */
export function isTimedRereadMarked(): boolean {
  return timed !== null;
}

/**
 * Whether a clock-started pass is marked and still running with no move
 * under way — the three things that make a read failing right now the
 * clock's, as far as a guard that is told only a URL can know. A part a
 * person opened in the same instant fails inside the same pass; the part
 * tells the two apart by whether it has anything on show.
 */
export function isTimedRereadRunning(): boolean {
  if (timed === null) return false;
  const { state } = timed.router;
  return state.revalidation !== "idle" && state.navigation.state === "idle";
}
