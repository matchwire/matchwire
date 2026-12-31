import { expect, type Page } from "@playwright/test";

/**
 * The brief editor's shared walks: a draft from /jobs/new, and the statutory
 * sections filled to the publish gate. Owned here so every posting journey
 * (the lifecycle spec, the internet-listing spec) fills the same twelve items
 * the same way and a renamed control is one edit.
 */

/** Create a draft via /jobs/new; the first save lands on the brief. */
export async function createDraft(page: Page, title: string): Promise<string> {
  await page.goto("/jobs/new");
  // The workspace is a controlled form — wait for React before typing.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("posting-title").fill(title);
  await page.getByTestId("md-editor-textarea").fill("Build an AI-native talent marketplace.");
  await page.getByTestId("posting-save").click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}\/brief$/);
  // The URL changes before React commits the new tree. Wait for a brief-only
  // control so input is never sent to the discarded creation form.
  await expect(page.getByTestId("posting-description-rewrite")).toBeVisible();
  return new URL(page.url()).pathname.split("/").at(-2) as string;
}

/** Fill every statutory section of the editor (checklist → all green after save). */
export async function fillStatutorySections(page: Page): Promise<void> {
  // Work location is the mixed-list picker: drill into a region and
  // add a second site, so the saved posting carries a real multi-entry list.
  await page.getByTestId("posting-job-locations-country").selectOption("JP");
  await page.getByTestId("posting-job-locations-region").selectOption("JP-13");
  await expect(page.getByTestId("posting-job-locations-chip-JP-13")).toHaveText(/Tokyo/);
  await page.getByTestId("posting-job-locations-region").selectOption("JP-27");
  await expect(page.getByTestId("posting-job-locations-chip-JP-27")).toHaveText(/Osaka/);
  await page
    .getByTestId("posting-place-of-work")
    .fill("Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo");
  await page.getByTestId("posting-place-of-work-change-scope").fill("Company-designated offices");
  await page.getByTestId("posting-work-scope-change").fill("Duties assigned by the company");
  await page.getByTestId("posting-salary-min").fill("8000000");
  await page.getByTestId("posting-salary-max").fill("14000000");
  await page.getByTestId("posting-contract-type").selectOption("indefinite");
  await page.getByTestId("posting-probation").selectOption("exists");
  await page.getByTestId("posting-probation-detail").fill("Three months (same terms)");
  await page.getByTestId("posting-has-working-hours").check();
  await page.getByTestId("posting-work-start").fill("09:00");
  await page.getByTestId("posting-work-end").fill("18:00");
  await page.getByTestId("posting-break-minutes").fill("60");
  await page.getByTestId("posting-overtime").check();
  await page
    .getByTestId("posting-holidays")
    .fill("Weekends, public holidays and year-end holidays");
  await page.getByTestId("posting-insurance-health_insurance").check();
  await page.getByTestId("posting-insurance-employees_pension").check();
  await page.getByTestId("posting-smoking-measures").selectOption("no_smoking_indoors");
}
