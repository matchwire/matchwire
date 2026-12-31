import { expect, type Page, test } from "@playwright/test";
import { readVrtClock } from "../../helpers/vrt-clock";
import {
  stableScanTarget,
  themeForProject,
  VRT_STABLE_REALMS,
  type VrtStableScanTargetId,
  type VrtTheme,
} from "../../helpers/vrt-inventory";
import { VRT_LEGAL_PORT } from "../../helpers/vrt-legal";
import { VRT_PAGE_SHOT_TAG } from "../../helpers/vrt-projects.ts";
import { shootMasked } from "../../helpers/vrt-shoot.ts";

const THEME_COOKIE_NAME = "mw_theme";
const LEGAL_ORIGIN = `http://localhost:${VRT_LEGAL_PORT}`;

async function openPinnedLegal(page: Page, theme: VrtTheme, url: string): Promise<void> {
  await page.clock.setFixedTime(await readVrtClock());
  await page.context().addCookies([{ name: THEME_COOKIE_NAME, value: theme, url: LEGAL_ORIGIN }]);
  await page.goto(url);
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true", {
    timeout: 15_000,
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

interface LegalPage {
  target: VrtStableScanTargetId;
  /** The arm's own proof: the DOM the shot must contain before it is taken. */
  prove: (page: Page) => Promise<void>;
}

const LEGAL_PAGES: LegalPage[] = [
  {
    target: "candidate-legal-notice-first",
    prove: async (page) => {
      await expect(page.getByTestId("legal-notice-kicker")).toHaveCount(0);
      await expect(page.getByTestId("legal-notice-summary")).toHaveCount(0);
      await expect(page.getByTestId("legal-notice-consent")).toHaveCount(1);
      // Hydrated and no row opened yet: the box is disabled (D-085).
      await expect(page.getByTestId("legal-notice-consent")).toBeDisabled();
    },
  },
  {
    target: "onboarding-material-legal-notice-revision",
    prove: async (page) => {
      await expect(page.getByTestId("legal-notice-summary")).toBeVisible();
      await expect(page.getByTestId("legal-notice-effective-terms")).toBeVisible();
      await expect(page.getByTestId("legal-notice-consent")).toHaveCount(1);
      // Hydrated and no row opened yet: the box is disabled (D-085).
      await expect(page.getByTestId("legal-notice-consent")).toBeDisabled();
    },
  },
];

function shootLegalPage(entry: LegalPage): void {
  const target = stableScanTarget(entry.target);
  test.describe(target.realm, () => {
    test.use({ storageState: VRT_STABLE_REALMS[target.realm].storageState });
    for (const tag of ["@desktop", "@mobile"] as const) {
      test(`${target.slug} page ${tag}`, { tag: VRT_PAGE_SHOT_TAG }, async ({ page }, testInfo) => {
        await openPinnedLegal(page, themeForProject(testInfo.project.name), target.url);
        await entry.prove(page);
        await shootMasked(page, `page-${target.slug}.png`, { fullPage: true, mask: [] });
      });
    }
  });
}

for (const entry of LEGAL_PAGES) shootLegalPage(entry);
