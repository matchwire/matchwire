import { test } from "@playwright/test";
import {
  ENTRANCE_VIEWPORT,
  expectCardHiddenWhileFrameIncomplete,
  expectEntranceDrawnWithoutShift,
  recordLayoutShifts,
} from "../helpers/entrance-cls";

const PATH = "/signin?intent=register";

test.describe("candidate sign-up card stays in place as the document arrives", () => {
  test.use({ viewport: ENTRANCE_VIEWPORT });

  test("ten loads over slow 4G record zero layout shifts", async ({ page, context }) => {
    test.setTimeout(120_000);
    await recordLayoutShifts(context);
    await expectEntranceDrawnWithoutShift(page, PATH, 10);
  });

  test("a document cut after the heading keeps the hidden card’s space and shows the theme button", async ({
    page,
  }) => {
    await expectCardHiddenWhileFrameIncomplete(page, PATH);
  });
});
