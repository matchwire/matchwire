import type { Page } from "@playwright/test";

/** The ceiling of the waits a slow read can hold up — hydration, the face's own reads, a busy region: past it the face is a red, never a scan and never a picture. */
export const STABLE_SETTLE_TIMEOUT_MS = 15_000;

/**
 * Frames in which nothing moves — no React commit, no node or text change,
 * the router idle and drawn — before a face counts as settled. Never zero:
 * the effects of the commit that drew a read run after it, and one of them
 * may ask for the next read.
 */
const STILL_FRAMES = 3;

/**
 * Runs in the page before any of its scripts: lets the settle see what React
 * has committed. React calls the DevTools hook on every commit of a root;
 * the hook installed here keeps the router state the committed tree holds
 * (the state object `RouterProvider` keeps in a hook of its own) and counts
 * the commits. The router going idle says a read has arrived; this says it
 * has been drawn — the provider hands each router state to React inside a
 * transition, which commits some frames later, and that many frames of a
 * still DOM pass in between.
 */
export function watchReactCommits(): void {
  type Fiber = { memoizedState: unknown; child: Fiber | null; sibling: Fiber | null };
  type Hook = { inject(renderer: unknown): number; renderers: Map<number, unknown> } & Record<
    string,
    unknown
  >;
  const scope = window as unknown as {
    __stableSettleCommits?: { count: number; routerState: unknown };
    __REACT_DEVTOOLS_GLOBAL_HOOK__?: Hook;
  };
  if (scope.__stableSettleCommits !== undefined) return;
  const commits: { count: number; routerState: unknown } = { count: 0, routerState: undefined };
  scope.__stableSettleCommits = commits;

  const isRouterState = (value: unknown): boolean =>
    typeof value === "object" &&
    value !== null &&
    "navigation" in value &&
    "revalidation" in value &&
    "fetchers" in value &&
    value.fetchers instanceof Map;
  // The provider sits a few fibers under the root; the walk gives up long
  // before it would cost a commit anything.
  const routerStateHeldBy = (root: Fiber): unknown => {
    const pending = [root];
    for (let visited = 0; visited < 500; visited += 1) {
      const fiber = pending.pop();
      if (fiber === undefined) return undefined;
      let hook = fiber.memoizedState as { memoizedState?: unknown; next?: unknown } | null;
      for (let nth = 0; nth < 50 && typeof hook === "object" && hook !== null; nth += 1) {
        if (isRouterState(hook.memoizedState)) return hook.memoizedState;
        hook = hook.next as typeof hook;
      }
      if (fiber.sibling !== null) pending.push(fiber.sibling);
      if (fiber.child !== null) pending.push(fiber.child);
    }
    return undefined;
  };

  const hook: Hook = scope.__REACT_DEVTOOLS_GLOBAL_HOOK__ ?? {
    renderers: new Map<number, unknown>(),
    supportsFiber: true,
    inject(renderer: unknown) {
      const id = this.renderers.size + 1;
      this.renderers.set(id, renderer);
      return id;
    },
    onCommitFiberUnmount() {},
    checkDCE() {},
  };
  const inner = hook.onCommitFiberRoot;
  hook.onCommitFiberRoot = function onCommitFiberRoot(this: unknown, ...args: unknown[]) {
    commits.count += 1;
    const root = args[1] as { current?: Fiber } | undefined;
    const held = root?.current === undefined ? undefined : routerStateHeldBy(root.current);
    if (held !== undefined) commits.routerState = held;
    if (typeof inner === "function") inner.apply(this, args);
  };
  scope.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
}

/**
 * Wait until the reads the face started itself have arrived and are drawn.
 * A face reads after it opens through a router fetcher, and the marks such a
 * read wears differ per face (a skeleton, a sentence, nothing), so the wait
 * reads the router the app exposes: no navigation, no revalidation, every
 * fetcher idle — a state that turns to loading in the same tick the read is
 * asked for. Arrived is not drawn, so it also requires that the tree React
 * last committed holds that very router state (`watchReactCommits`). Then
 * `STILL_FRAMES` frames have to pass with all of that still true, no further
 * commit and no node or text changed; a frame in which anything moved starts
 * the count again. A page with no router, or one whose committed tree never
 * shows the router's state, never settles and reddens at the ceiling.
 *
 * Not covered: a read asked for more than `STILL_FRAMES` frames after the
 * commit before it (a timer, a slow effect), and a read that does not go
 * through the router (README, "What the settle waits for").
 *
 * Two lanes wait here, each after planting `watchReactCommits` before the
 * page loads: the axe lane's `openStableTarget` and the VRT page pictures'
 * `settlePageShot`.
 */
export async function settleOwnReads(page: Page, targetId: string, timeout: number): Promise<void> {
  try {
    await page.waitForFunction(
      (stillFrames) => {
        const scope = window as unknown as {
          __reactRouterDataRouter?: {
            state: {
              navigation: { state: string };
              revalidation: string;
              fetchers: Map<string, { state: string }>;
            };
          };
          __stableSettleCommits?: { count: number; routerState: unknown };
          __stableSettle?: {
            observer: MutationObserver;
            moved: boolean;
            commits: number;
            still: number;
          };
        };
        const commits = scope.__stableSettleCommits;
        if (commits === undefined) return false;
        let watch = scope.__stableSettle;
        if (watch === undefined) {
          const started = {
            observer: new MutationObserver(() => {
              started.moved = true;
            }),
            moved: false,
            commits: commits.count,
            still: 0,
          };
          started.observer.observe(document.documentElement, {
            subtree: true,
            childList: true,
            characterData: true,
          });
          scope.__stableSettle = started;
          watch = started;
          return false;
        }
        const router = scope.__reactRouterDataRouter;
        const drawn =
          router !== undefined &&
          router.state.navigation.state === "idle" &&
          router.state.revalidation === "idle" &&
          Array.from(router.state.fetchers.values()).every((fetcher) => fetcher.state === "idle") &&
          commits.routerState === router.state;
        if (!drawn || watch.moved || watch.commits !== commits.count) {
          watch.moved = false;
          watch.commits = commits.count;
          watch.still = 0;
          return false;
        }
        watch.still += 1;
        if (watch.still < stillFrames) return false;
        watch.observer.disconnect();
        scope.__stableSettle = undefined;
        return true;
      },
      STILL_FRAMES,
      { polling: "raf", timeout },
    );
  } catch (error) {
    throw new Error(
      `${targetId}: the face's own reads did not arrive and get drawn within ${timeout}ms — the router stayed busy, React never committed the router's state, or the DOM kept moving`,
      { cause: error },
    );
  }
}
