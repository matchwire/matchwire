import { expect, test } from "@playwright/test";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

/**
 * Dark-ship floor of the env-gated social login: this suite's webServer pins
 * every MW_OAUTH_* pair empty (playwright.config.ts), so /signin must render
 * no social button at all.
 */

const PROVIDERS = ["google", "facebook", "linkedin"] as const;

test("/signin renders no social provider button when no env pair is set", async ({ page }) => {
  await page.goto("/signin");
  await expect(page.getByTestId("signin-submit")).toBeVisible();
  for (const provider of PROVIDERS) {
    await expect(page.getByTestId(`${provider}-signin`)).toHaveCount(0);
  }
});
