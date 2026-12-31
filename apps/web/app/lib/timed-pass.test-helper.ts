import { act } from "react";
import { beginTimedReread, endTimedReread, type TimedRereadRouter } from "./timed-reread";

/**
 * A clock's pass over the page, for the tests of the parts it re-reads: the
 * mark raised the way `useVisibleRefresh` and `useImportPoll` raise it,
 * around the router's own `revalidate()`.
 */
export async function timedPass(
  router: TimedRereadRouter & { revalidate: () => Promise<void> },
): Promise<void> {
  const pass = beginTimedReread(router);
  await act(async () => {
    await router.revalidate();
  });
  endTimedReread(pass);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * Runs `run` as if a clock's pass were under way for all of it: the mark is
 * up over a router that says it is re-reading. For a read a person starts
 * while the clock's pass is running — the guard marks that one too.
 */
export async function whileTimedPassRuns(
  router: TimedRereadRouter,
  run: () => Promise<void>,
): Promise<void> {
  const pass = beginTimedReread({
    state: {
      get location() {
        return router.state.location;
      },
      get matches() {
        return router.state.matches;
      },
      get loaderData() {
        return router.state.loaderData;
      },
      navigation: { state: "idle" },
      revalidation: "loading",
    },
  });
  try {
    await run();
  } finally {
    endTimedReread(pass);
  }
}
