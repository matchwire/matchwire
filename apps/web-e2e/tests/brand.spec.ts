import { expect, test } from "@playwright/test";
import { E2E_BRAND_WIRE } from "../helpers/db";

// #10b981 as getComputedStyle reports it.
const OVERRIDE_RGB = "rgb(16, 185, 129)";

test("wire utilities resolve to the MW_BRAND_WIRE override color", async ({ page }) => {
  await page.goto("/styleguide");

  // The bridge itself rides the <html> style attribute (guard rule 3's form).
  const htmlStyle = await page.locator("html").getAttribute("style");
  expect(htmlStyle).toContain("--color-wire");
  expect(htmlStyle).toContain(E2E_BRAND_WIRE);

  // §3 swatches: a bg-wire face and a text-wire-text link, both live
  // utilities over the overridden tokens.
  const swatch = page.locator(".bg-wire").first();
  await expect(swatch).toBeVisible();
  expect(await swatch.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe(
    OVERRIDE_RGB,
  );
  const link = page.locator(".text-wire-text").first();
  await expect(link).toBeVisible();
  expect(await link.evaluate((node) => getComputedStyle(node).color)).toBe(OVERRIDE_RGB);
});
