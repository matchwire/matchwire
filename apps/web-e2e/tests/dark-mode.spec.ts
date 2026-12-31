import { expect, test } from "@playwright/test";

// With prefers-color-scheme: dark and no [data-theme] override, measure that
// the page renders the design system's dark values. The test is read-only, so
// it can run in the fully parallel Chromium project.
test.use({ colorScheme: "dark" });

test("dark scheme renders the §3 dark background", async ({ page }) => {
  await page.goto("/");
  const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(background).toBe("rgb(18, 18, 42)"); // #12122a (§3 bg dark)
  await page.screenshot({ path: "artifacts/home-dark.png", fullPage: true });
});
