import { expect, type Page, test } from "@playwright/test";

// Exercise the office-frequency range selector's interactive behavior through its styleguide mount; real-page
// integration is covered separately. These are pure client-side interactions: no session, no seeding. The click
// semantics live in the exported pure function `toggleOfficeFrequencyStep` (unit + property tested); this spec
// checks that clicking inside the range selects a single step and choosing a second endpoint
// includes the steps in between.

async function openStyleguide(page: Page): Promise<void> {
  await page.goto("/styleguide");
  await expect(page.getByTestId("sg-root")).toHaveAttribute("data-hydrated", "true");
}

function step(page: Page, level: string) {
  return page.getByTestId(`sg-office-frequency-step-${level}`);
}

const LEVELS = [
  "remote_only",
  "office_monthly",
  "office_1_2_days",
  "office_3_4_days",
  "office_daily_remote_ok",
  "office_daily",
] as const;

async function expectPressed(page: Page, pressed: readonly string[]): Promise<void> {
  for (const level of LEVELS) {
    await expect(step(page, level)).toHaveAttribute(
      "aria-pressed",
      pressed.includes(level) ? "true" : "false",
    );
  }
}

test("Choosing two endpoints selects every office frequency between them", async ({ page }) => {
  await openStyleguide(page);
  // The demo starts with a three-step range; an inside click collapses it to
  // one step, which is the endpoint the walk below starts from.
  await step(page, "office_monthly").click();
  await expectPressed(page, ["office_monthly"]);
  // Extending to a second endpoint automatically includes every intermediate step.
  await step(page, "office_daily_remote_ok").click();
  await expectPressed(page, [
    "office_monthly",
    "office_1_2_days",
    "office_3_4_days",
    "office_daily_remote_ok",
  ]);
  await expect(page.getByTestId("sg-office-frequency-state")).toContainText(
    // copy-free: The range combines the two selected endpoint labels.
    "A few times a month–Every day (home option needed)",
  );
});
