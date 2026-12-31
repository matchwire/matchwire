import { expect, type Page } from "@playwright/test";
import { E2E_PORT } from "./db.ts";
import { STABLE_SETTLE_TIMEOUT_MS, settleOwnReads, watchReactCommits } from "./own-reads-settle.ts";
import { readVrtClock } from "./vrt-clock.ts";
import type { VrtStableScanTarget, VrtTheme } from "./vrt-inventory.ts";

const THEME_COOKIE_NAME = "mw_theme";

// The spec that holds the wait's two readings on a fixture page reads it from here.
export { STABLE_SETTLE_TIMEOUT_MS, settleOwnReads };

/**
 * Open one stable scan target the way the axe lane does and settle it: the
 * VRT clock, the theme cookie, hydration, the face's own reads arrived and
 * drawn (`settleOwnReads`, through the commit watch planted before the page
 * loads), no busy region, no toast, and the one dialog a
 * modal face keeps open. Every spec under `tests/axe/` that opens a product
 * face opens it here, so all of them measure the same settled face
 * (`axe-entrance.ts` holds that). `settleTimeout` exists for the spec that
 * proves a read which never arrives is a red.
 */
export async function openStableTarget(
  page: Page,
  theme: VrtTheme,
  target: VrtStableScanTarget,
  { settleTimeout = STABLE_SETTLE_TIMEOUT_MS }: { settleTimeout?: number } = {},
): Promise<void> {
  await page.clock.setFixedTime(await readVrtClock());
  await page
    .context()
    .addCookies([{ name: THEME_COOKIE_NAME, value: theme, url: `http://localhost:${E2E_PORT}` }]);
  await page.addInitScript(watchReactCommits);
  await page.goto(target.url);
  const settleTestId = "settleTestId" in target ? target.settleTestId : "shell-header";
  await expect(page.getByTestId(settleTestId)).toHaveAttribute("data-hydrated", "true", {
    timeout: STABLE_SETTLE_TIMEOUT_MS,
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await settleOwnReads(page, target.id, settleTimeout);
  // The second net for a read that says so itself: a slide-over's vessel
  // wears `aria-busy` while its panel is in flight.
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, {
    timeout: STABLE_SETTLE_TIMEOUT_MS,
  });
  await expect(page.getByTestId("toast")).toHaveCount(0);
  // A modal face is scanned with its one dialog open; every other face settles
  // on no dialog at all, so a stray one is a red, never a scanned surface.
  const modal = "modal" in target && target.modal === true;
  await expect(page.locator('[role="dialog"]:visible')).toHaveCount(modal ? 1 : 0);
  await page.addStyleTag({
    content: "*,*::before,*::after{animation:none!important;transition:none!important}",
  });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}
