import type { Page, Route } from "@playwright/test";

/**
 * Hold a route's fetcher POSTs at the network until `release()`, counting
 * them: a rail's in-flight face is read while the answer
 * is owed, and the count pins "one POST per press". GETs (the revalidation
 * behind the answer) pass untouched. The route is removed on release.
 *
 * `pattern` is the Playwright URL glob of the route's `.data` endpoint —
 * `"**\/pipeline/*.data*"`, `"**\/org/members.data*"` — so a walk holds
 * only the rail it reads, never the shell's other traffic.
 */
export async function holdPosts(
  page: Page,
  pattern: string,
): Promise<{ count: () => number; release: () => Promise<void> }> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  // Each held POST's continuation, awaited before the route is removed —
  // unrouting first would settle the route under the handler's own continue.
  const heldPosts: Promise<void>[] = [];
  const handler = async (route: Route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const continued = gate.then(() => route.continue());
    heldPosts.push(continued);
    await continued;
  };
  await page.route(pattern, handler);
  return {
    count: () => heldPosts.length,
    release: async () => {
      open();
      await Promise.all(heldPosts);
      await page.unroute(pattern, handler);
    },
  };
}
