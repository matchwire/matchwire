import { expect, type Page, test } from "@playwright/test";

// Exercise the salary-rows component's interactive behavior through its
// styleguide mount; real-page integration is covered separately. These are
// pure client-side interactions with no session or seeding. The change
// semantics live in the exported pure functions (unit tested); this spec
// asserts the wired component behaves the same through a real browser — a
// suggested on-demand row appears as an unset row on confirmation.

async function openStyleguide(page: Page): Promise<void> {
  await page.goto("/styleguide");
  await expect(page.getByTestId("sg-root")).toHaveAttribute("data-hydrated", "true");
}

test("Adding the suggested currency creates an unset row until a lower bound is entered", async ({
  page,
}) => {
  await openStyleguide(page);
  // JPY and USD already have derived rows, so only EUR remains as a suggestion.
  const suggest = page.getByTestId("sg-salary-rows-input-suggest-EUR");
  await expect(suggest).toContainText(
    // copy-free: The suggestion includes the currency from the styleguide example.
    "Jobs paid in EUR are inside your current frame with no salary condition. You can set a lower bound.",
  );
  await expect(page.getByTestId("sg-salary-rows-input-row-EUR")).toHaveCount(0);
  await page.getByTestId("sg-salary-rows-input-add-EUR").click();
  // Adding the suggestion creates an unset row with its note and removes the suggestion.
  await expect(page.getByTestId("sg-salary-rows-input-row-EUR")).toBeVisible();
  await expect(page.getByTestId("sg-salary-rows-input-note-EUR")).toBeVisible();
  await expect(suggest).toHaveCount(0);
  // Selecting a lower bound confirms the row.
  await page.getByTestId("sg-salary-rows-input-min-EUR").fill("60000");
  await expect(page.getByTestId("sg-salary-rows-input-note-EUR")).toHaveCount(0);
});
