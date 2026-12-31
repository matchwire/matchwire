import { expect, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import {
  COARSE_TARGET_MIN_PX,
  collectPressableTargets,
  EDGE_BAND_TOLERANCE_PX,
  overlappingTargets,
  PRESSABLE_TARGET_SELECTOR,
  REPAIRED_TARGET_SELECTORS,
  undersizedTargets,
} from "../../helpers/target-size";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * The avatar crop dialog opens only after a file is picked, so the stable-face
 * walks (`targets.axe.spec.ts`) never draw it. This spec opens it over the
 * staff settings' account tab and reads it the census way (D-282): under
 * `hasTouch` on the mobile project every pressable target of the open dialog
 * reaches 44×44 and none crosses another, and the grown zoom slider answers a
 * tap on its top edge; on the desktop project the slider keeps its fine box.
 * Nothing is saved, so the seeded world the other specs read does not move.
 * Dark projects are skipped — a hit box does not change with the theme.
 */
test("uses 44×44 coarse pointer targets in the avatar cropper and keeps the slider height for fine pointers", async ({
  browser,
}, testInfo) => {
  const theme = themeForProject(testInfo.project.name);
  const viewport = viewportForProject(testInfo.project.name);
  test.skip(theme === "dark", "Only light projects measure hit areas because theme has no effect");
  const coarse = viewport === "mobile";
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport, theme }),
    hasTouch: coarse,
    storageState: VRT_STABLE_REALMS.staff.storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  try {
    await openStableTarget(page, theme, stableScanTarget("staff-settings-account"));
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(coarse);

    // A picture drawn in the page: the dialog needs a file the browser can decode.
    const picture = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 800;
      canvas.height = 600;
      const drawing = canvas.getContext("2d");
      if (drawing === null) throw new Error("no 2d context");
      drawing.fillRect(100, 100, 400, 300);
      return canvas.toDataURL("image/png").split(",")[1] ?? "";
    });
    await page.getByTestId("avatar-file").setInputFiles({
      name: "portrait.png",
      mimeType: "image/png",
      buffer: Buffer.from(picture, "base64"),
    });
    const slider = page.getByTestId("avatar-zoom");
    await expect(slider).toBeVisible();
    await expect(page.getByTestId("avatar-crop-viewport")).toBeVisible();
    const sliderBox = await slider.boundingBox();
    if (!sliderBox) throw new Error("unreachable");

    if (!coarse) {
      // The browser's own height for a range input (16 here), never the grown 44.
      expect(sliderBox.height).toBeLessThan(24);
      return;
    }

    const targets = await page.evaluate(collectPressableTargets, {
      pressable: PRESSABLE_TARGET_SELECTOR,
      exemptions: [],
      repaired: REPAIRED_TARGET_SELECTORS.join(", "),
      bandTolerance: EDGE_BAND_TOLERANCE_PX,
    });
    await testInfo.attach("crop-dialog-targets.json", {
      body: JSON.stringify(targets, null, 2),
      contentType: "application/json",
    });
    // The open dialog hides everything behind it, so the census is the dialog's own five.
    expect(targets.map((target) => target.label.split(" ")[0]).sort()).toEqual([
      'button[data-testid="avatar-crop-apply"]',
      'button[data-testid="avatar-crop-cancel"]',
      'button[data-testid="avatar-crop-viewport"]',
      'button[data-testid="dialog-close"]',
      'input[data-testid="avatar-zoom"]',
    ]);
    expect(
      undersizedTargets(targets, COARSE_TARGET_MIN_PX),
      "coarse: hit boxes under 44px",
    ).toEqual([]);
    expect(overlappingTargets(targets), "coarse: hit boxes that cross each other").toEqual([]);

    // The grown box is pressable: its top edge is 14px above the 16px track.
    await expect(slider).toHaveValue("1");
    await slider.tap({ position: { x: sliderBox.width * 0.75, y: 1 } });
    await expect(slider).not.toHaveValue("1");
  } finally {
    await context.close();
  }
});
