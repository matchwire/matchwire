import { expect, type Page, type TestInfo, test } from "@playwright/test";
import { openStableTarget, settleOwnReads } from "../../helpers/axe-stable-target";
import { stableScanTarget, VRT_STABLE_REALMS } from "../../helpers/vrt-inventory";

/**
 * The settle of `openStableTarget`, proved by building the escape it closes:
 * a face reads after it opens, the read is held back, and the opener has to
 * come back with the content drawn — or not come back at all.
 *
 * The readings below are taken once, the moment the opener returns
 * (`page.evaluate`). An auto-retrying `expect` would wait for the content by
 * itself and pass over an opener that waited for nothing.
 *
 * One project runs it: what is proved is the opener's order of waits, which
 * neither the theme nor the viewport changes.
 */

const HELD_MS = 1_500;

test.use({ storageState: VRT_STABLE_REALMS.staff.storageState });

function oneProjectOnly(testInfo: TestInfo): void {
  test.skip(
    testInfo.project.name !== "desktop-light",
    "Only desktop-light checks step timing because theme and width have no effect",
  );
}

/** How many elements wearing a test id are drawn right now — read once, never retried. */
function drawnNow(page: Page, testIdPattern: string): Promise<number> {
  return page.evaluate((pattern) => {
    const matcher = new RegExp(pattern);
    return [...document.querySelectorAll<HTMLElement>("[data-testid]")].filter(
      (element) =>
        matcher.test(element.dataset.testid ?? "") && element.getClientRects().length > 0,
    ).length;
  }, testIdPattern);
}

/** Hold every request the face makes for `wire` back by `HELD_MS`; resolves to how many were held. */
async function holdBack(page: Page, wire: RegExp): Promise<{ held: () => number }> {
  let held = 0;
  await page.route(wire, async (route) => {
    held += 1;
    await new Promise((resolve) => setTimeout(resolve, HELD_MS));
    await route.continue();
  });
  return { held: () => held };
}

test("waits for account settings content to replace the skeleton after a slow load", async ({
  page,
}, testInfo) => {
  oneProjectOnly(testInfo);
  const wire = await holdBack(page, /\/api\/org-settings-account(\.data)?(\?|$)/);
  await openStableTarget(page, "light", stableScanTarget("staff-settings-account"));
  expect(wire.held(), "the account read went through the held wire").toBeGreaterThan(0);
  expect(await drawnNow(page, "^settings-skeleton-")).toBe(0);
  expect(await drawnNow(page, "^account-email$")).toBe(1);
});

test("waits for reviewer panel content to replace the loading message after a slow load", async ({
  page,
}, testInfo) => {
  oneProjectOnly(testInfo);
  const wire = await holdBack(
    page,
    /\/evaluation-requests\/[^/]+\/candidates\/[^/?]+(\.data)?(\?|$)/,
  );
  await openStableTarget(page, "light", stableScanTarget("staff-evaluate-panel"));
  expect(wire.held(), "the candidate read went through the held wire").toBeGreaterThan(0);
  expect(await drawnNow(page, "^evaluation-candidate-loading$")).toBe(0);
  expect(await drawnNow(page, "^evaluation-candidate-summary$")).toBe(1);
});

test("fails the opening step when the read times out", async ({ page }, testInfo) => {
  oneProjectOnly(testInfo);
  let release: () => void = () => undefined;
  const never = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  await page.route(/\/api\/org-settings-account(\.data)?(\?|$)/, async (route) => {
    held += 1;
    await never;
    await route.abort();
  });
  try {
    await expect(
      openStableTarget(page, "light", stableScanTarget("staff-settings-account"), {
        settleTimeout: 2_000,
      }),
    ).rejects.toThrow(/staff-settings-account: the face's own reads did not arrive/);
    expect(held, "the account read went through the held wire").toBeGreaterThan(0);
    // Still the unsettled face: the opener refused it instead of handing it on.
    expect(await drawnNow(page, "^settings-skeleton-account$")).toBe(1);
  } finally {
    release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

/**
 * The two readings of the wait itself, on a page that is nothing but them: a
 * router that says idle, and the record of what React committed. The delayed
 * reads above pass on arrival alone when the checks after the wait happen to
 * outlast the commit; here the commit is the only thing that moves.
 */
const READINGS_PAGE = `<!doctype html><html><body><p id="content">fixture</p><script>
  const state = { navigation: { state: "idle" }, revalidation: "idle", fetchers: new Map() };
  window.__reactRouterDataRouter = { state };
  window.__stableSettleCommits = { count: 0, routerState: undefined };
</script></body></html>`;
const NEVER_MS = 700;

test("waits for the committed tree to reflect current state even when the router is idle", async ({
  page,
}, testInfo) => {
  oneProjectOnly(testInfo);
  await page.setContent(READINGS_PAGE);
  // Arrived, not drawn: React's last commit holds an older state object.
  await page.evaluate(() => {
    const scope = window as unknown as { __stableSettleCommits: { routerState: unknown } };
    scope.__stableSettleCommits.routerState = { stale: true };
  });
  await expect(settleOwnReads(page, "fixture", NEVER_MS)).rejects.toThrow(/did not arrive/);
  // The commit lands a moment into the wait, and only then does it end.
  const landed = page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        setTimeout(() => {
          const scope = window as unknown as {
            __reactRouterDataRouter: { state: unknown };
            __stableSettleCommits: { count: number; routerState: unknown };
          };
          scope.__stableSettleCommits.count += 1;
          scope.__stableSettleCommits.routerState = scope.__reactRouterDataRouter.state;
          resolve(performance.now());
        }, 300);
      }),
  );
  await settleOwnReads(page, "fixture", 5_000);
  const settledAt = await page.evaluate(() => performance.now());
  expect(settledAt).toBeGreaterThan(await landed);
});

test("waits until both commits and DOM updates stop", async ({ page }, testInfo) => {
  oneProjectOnly(testInfo);
  await page.setContent(READINGS_PAGE);
  await page.evaluate(() => {
    const scope = window as unknown as {
      __reactRouterDataRouter: { state: unknown };
      __stableSettleCommits: { count: number; routerState: unknown };
      __moving?: "commits" | "text" | "none";
    };
    scope.__stableSettleCommits.routerState = scope.__reactRouterDataRouter.state;
    scope.__moving = "commits";
    // One move in every frame: no frame is a still one.
    let frame = 0;
    const tick = () => {
      frame += 1;
      if (scope.__moving === "commits") scope.__stableSettleCommits.count += 1;
      if (scope.__moving === "text") {
        const content = document.getElementById("content");
        if (content !== null) content.textContent = `fixture ${frame}`;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await expect(settleOwnReads(page, "fixture", NEVER_MS)).rejects.toThrow(/did not arrive/);
  await page.evaluate(() => {
    (window as unknown as { __moving: string }).__moving = "text";
  });
  await expect(settleOwnReads(page, "fixture", NEVER_MS)).rejects.toThrow(/did not arrive/);
  await page.evaluate(() => {
    (window as unknown as { __moving: string }).__moving = "none";
  });
  await settleOwnReads(page, "fixture", 5_000);
});
