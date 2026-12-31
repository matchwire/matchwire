import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signIn } from "../helpers/session";

/** Preserve existing `/intent` deep links with a permanent redirect to the ADR-0084 conditions surface. */

test("The /intent deep link redirects permanently to /conditions", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  await signIn(page, `intent-redirect-${suffix}@example.com`, "Redirect Candidate");

  // Inspect the raw response so the assertion distinguishes a permanent redirect from browser navigation.
  const raw = await page.request.get("/intent", { maxRedirects: 0 });
  expect(raw.status()).toBe(301);
  expect(raw.headers().location).toBe("/conditions");

  // Browser navigation follows the redirect to the canonical conditions surface.
  await page.goto("/intent");
  await expect(page).toHaveURL(/\/conditions$/);
  await expect(page.getByTestId("conditions-module")).toBeVisible();
});
