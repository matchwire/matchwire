import { expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import {
  CONTROL_ROW_TOLERANCE_PX,
  type ControlRowPair,
  readControlRows,
  unevenControlRows,
} from "../../helpers/control-rows";
import { E2E_PORT } from "../../helpers/db";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * The calendar's two faces that open only after a press, so the stable-face
 * walk (`pages.axe.spec.ts`) never reads their control rows (design §8): the
 * card that adds a slot, with its repeat opened, and the lead-time popover.
 * The candidate's home is opened through the stable target and the
 * navigation's calendar link is pressed — the staff calendar has no lead-time
 * entrance. Both faces are read with the stable walk's own row read: the
 * start and end fields, and the lead number and its unit select, are the same
 * height and start at the same top edge. The card's fields and the popover's
 * number field are all the height of the unit select, which is the shared
 * compact control. The two shortcut buttons under the repeat's end date sit
 * on one line and wear that date field's height.
 *
 * Only `desktop-light` runs it — the project is a fine-pointer window, where
 * nothing grows a control to 44, and a box does not change with the theme.
 * Nothing is saved.
 */
const pairOf = (
  rows: readonly ControlRowPair[],
  fieldTestId: string,
  otherTestId: string,
): ControlRowPair | undefined =>
  rows.find(({ field, other }) => field.testId === fieldTestId && other.testId === otherTestId);

async function box(page: Page, testId: string): Promise<{ top: number; height: number }> {
  const read = await page.getByTestId(testId).boundingBox();
  if (read === null) throw new Error(`${testId} is not drawn`);
  return { top: read.y, height: read.height };
}

test("aligns field, selector and button heights and top edges in candidate calendar slot cards and upcoming appointment popovers", async ({
  browser,
}, testInfo) => {
  test.skip(
    themeForProject(testInfo.project.name) !== "light" ||
      viewportForProject(testInfo.project.name) !== "desktop",
    "Only desktop-light measures these theme-independent boxes at a 1280px mouse viewport",
  );
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "desktop", theme: "light" }),
    storageState: VRT_STABLE_REALMS.candidate.storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("candidate-home"));
    await page.locator('nav a[href="/calendar"]:visible').first().click();
    await expect(page.getByTestId("availability-calendar")).toBeVisible();
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(false);

    // The card: press until the hydrated page answers.
    await expect(async () => {
      await page.getByTestId("availability-add-button").click();
      await expect(page.getByTestId("availability-add-card")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await page.getByTestId("availability-card-repeat").check();
    await expect(page.getByTestId("availability-card-until")).toBeVisible();

    const cardRows = await page.evaluate(readControlRows);
    await testInfo.attach("card-control-rows.json", {
      body: JSON.stringify(cardRows, null, 2),
      contentType: "application/json",
    });
    expect(
      pairOf(cardRows, "availability-card-start", "availability-card-end"),
      "the card's start and end are read as one row",
    ).toBeDefined();
    expect(unevenControlRows(cardRows, "desktop"), "card: uneven control rows").toEqual([]);

    const until = await box(page, "availability-card-until");
    const twoWeeks = await box(page, "availability-card-chip-2w");
    const fourWeeks = await box(page, "availability-card-chip-4w");
    for (const [name, chip] of [
      ["2w", twoWeeks],
      ["4w", fourWeeks],
    ] as const) {
      expect(
        Math.abs(chip.height - until.height),
        `the ${name} shortcut wears the end date's height (${chip.height} / ${until.height})`,
      ).toBeLessThanOrEqual(CONTROL_ROW_TOLERANCE_PX);
    }
    expect(
      Math.abs(twoWeeks.top - fourWeeks.top),
      "the two shortcuts sit on one line",
    ).toBeLessThanOrEqual(CONTROL_ROW_TOLERANCE_PX);

    const cardFields = await Promise.all(
      ["availability-card-date", "availability-card-start", "availability-card-until"].map(
        async (testId) => ({ testId, ...(await box(page, testId)) }),
      ),
    );

    await page.getByTestId("availability-card-cancel").click();
    await expect(page.getByTestId("availability-add-card")).toHaveCount(0);

    // The lead-time popover.
    await page.getByTestId("availability-legend-lead").click();
    await expect(page.getByTestId("availability-lead-popover")).toBeVisible();
    const leadRows = await page.evaluate(readControlRows);
    await testInfo.attach("lead-control-rows.json", {
      body: JSON.stringify(leadRows, null, 2),
      contentType: "application/json",
    });
    expect(
      pairOf(leadRows, "availability-lead-value", "availability-lead-unit"),
      "the lead number and its unit are read as one row",
    ).toBeDefined();
    expect(unevenControlRows(leadRows, "desktop"), "lead popover: uneven control rows").toEqual([]);
    const unit = await box(page, "availability-lead-unit");
    for (const field of cardFields) {
      expect(
        Math.abs(field.height - unit.height),
        `${field.testId} is the unit select's height (${field.height} / ${unit.height})`,
      ).toBeLessThanOrEqual(CONTROL_ROW_TOLERANCE_PX);
    }
    await page.getByTestId("availability-lead-close").click();
  } finally {
    await context.close();
  }
});
