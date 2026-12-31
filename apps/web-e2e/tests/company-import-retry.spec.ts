import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { processQueuedOrgImportSources } from "../helpers/import-worker";
import { signInStaff } from "../helpers/session";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";

const FETCH_FAILED_COPY =
  "Could not fetch the page. There is no connection, or the site did not return it. Try again.";

test("company source explains failure, returns to waiting on retry and loads on the next run", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `company-import-retry-${suffix}@example.com`;
  await signInStaff(page, email, "Import Retry Staff");
  const organizationId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          "SELECT organization_id AS id FROM staff_auth_users WHERE email = $1",
          [email],
        )
      ).rows[0]?.id,
  );
  if (organizationId === undefined) throw new Error("staff account has no organization");
  const url = `https://import-e2e.example.com/company/${suffix}/fails`;

  try {
    await page.goto("/company");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expectHydrated(page);
    await page.getByTestId("import-url-input").fill(url);
    await expect(page.getByTestId("import-url-add")).toBeEnabled({ timeout: 1500 });
    await page.getByTestId("import-url-add").click();
    await page.getByTestId("import-submit").click();
    const row = page.getByTestId("import-row").filter({ hasText: url });
    await expect(row).toContainText("Waiting");

    // The scripted fetch answers 404 for a "fails" URL: permanent → failed.
    expect(await processQueuedOrgImportSources(organizationId, [url])).toBe(1);
    await page.reload();
    await expectHydrated(page);
    await expect(row).toContainText("Failed");
    await expect(row.getByTestId("import-row-error")).toHaveText(FETCH_FAILED_COPY);
    const retry = row.locator('[data-testid^="import-row-retry-"]');
    await expect(retry).toBeVisible();

    // Retry re-queues the same row: chip back to Waiting, the control gone with the failed state.
    await retry.click();
    await expect(row).toContainText("Waiting");
    await expect(row.locator('[data-testid^="import-row-retry-"]')).toHaveCount(0);
    await expect(row.getByTestId("import-row-error")).toHaveCount(0);

    // The re-run reads the stored URL again; with the site answering, the row drafts (intro + 1 fact).
    expect(await processQueuedOrgImportSources(organizationId, [url], () => 200)).toBe(1);
    await page.reload();
    await expectHydrated(page);
    // copy-free: the loaded count combines the introduction and one fact.
    await expect(row).toContainText("Loaded (2)");
    await expect(row.locator('[data-testid^="import-row-retry-"]')).toHaveCount(0);

    // The registered row's name is whole on the row: an unbroken word in its
    // place folds inside the rail instead of being cut (D-327).
    await expectTypedValuesFold(page, ["rail-registered-name"]);
  } finally {
    await withDb((client) =>
      client.query(
        "DELETE FROM organization_import_sources WHERE organization_id = $1 AND ref = $2",
        [organizationId, url],
      ),
    );
  }
});
