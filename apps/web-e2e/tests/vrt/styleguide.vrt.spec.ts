import { expect, test } from "@playwright/test";
import { SECTIONS } from "../../helpers/styleguide-sections";
import { themeForProject, type VrtTheme } from "../../helpers/vrt-inventory";
import { shootMasked } from "../../helpers/vrt-shoot.ts";

// Deterministic /styleguide captures for ADR-0097 layer ④.
// Protocol: wait for the hydration beacon and document.fonts.ready, pin the
// theme through the page's own toggle (never `auto`) with the matching
// colorScheme emulated at the project level (kills OS-scheme-dependent
// scrollbar/form-control rendering); animations are disabled at capture
// time (config expect.toHaveScreenshot). Overlays (dialog / sheet /
// dropdown-menu / toast) are captured CLOSED — trigger buttons only; the
// toast's 4s auto-dismiss timer is never started.
//
// Routing: @desktop tests run in the desktop-{light,dark} projects (one
// shot per `SECTIONS` entry ×2 themes), @mobile in mobile-{light,dark}
// (fullPage smoke ×2 = 2) — the config's per-project `grep` does the
// selection.
//
// A section shot is taken on a page that draws that section alone: where a
// section stands in the full page has a fractional part (the header, the
// wrapped contents list and every section above it are fractional heights),
// and moving a section by a fraction of a pixel repaints its glyph edges and
// 1px rules. In place, a section added or removed anywhere above moved every
// shot below it, and an edit that rewrapped the contents list moved every
// shot. Alone, each section starts at the same whole pixel, so only the
// edited section's shots and the mobile smoke move.

async function openPinned(page: import("@playwright/test").Page, theme: VrtTheme): Promise<void> {
  await page.goto("/styleguide");
  const root = page.getByTestId("sg-root");
  await expect(root).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId(`sg-theme-${theme}`).click();
  await expect(root).toHaveAttribute("data-theme", theme);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/**
 * Stop drawing everything in `main` but one section. A section that is no
 * longer a direct child of `main` loses its box with the rest, and the
 * shooter refuses a target with no box.
 */
async function drawAlone(page: import("@playwright/test").Page, section: string): Promise<void> {
  await page.addStyleTag({
    content: `[data-testid="sg-root"] > main > :not(#sg-${section}) { display: none !important; }`,
  });
}

test("sections on the page match the shared SECTIONS list @desktop", async ({ page }) => {
  // Divergence guard: a styleguide section added without
  // updating helpers/styleguide-sections.ts (and committing its baselines)
  // fails here on count/id — the matrix silently thinning out is not a mode.
  await page.goto("/styleguide");
  await expect(page.getByTestId("sg-root")).toHaveAttribute("data-hydrated", "true");
  const ids = await page.$$eval('section[id^="sg-"]', (sections) =>
    sections.map((section) => section.id).sort(),
  );
  expect(ids).toEqual(SECTIONS.map((section) => `sg-${section}`).sort());
});

for (const section of SECTIONS) {
  test(`${section} section @desktop`, async ({ page }, testInfo) => {
    await openPinned(page, themeForProject(testInfo.project.name));
    await drawAlone(page, section);
    // Element scope: the coverage check counts only registered renders that
    // reach this section's box. /styleguide carries none of them today, so it
    // is a 0-hit no-op — it stands so that a section growing a decision card
    // reddens HERE and not four faces away.
    await shootMasked(page.locator(`#sg-${section}`), `sg-${section}.png`);
  });
}

test("full page smoke @mobile", async ({ page }, testInfo) => {
  await openPinned(page, themeForProject(testInfo.project.name));
  await shootMasked(page, "styleguide-full.png", { fullPage: true });
});
