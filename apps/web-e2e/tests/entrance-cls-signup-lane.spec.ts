import { test } from "@playwright/test";
import {
  ENTRANCE_VIEWPORT,
  expectEntranceDrawnWithoutShift,
  recordLayoutShifts,
} from "../helpers/entrance-cls";

const PATH = "/org/signup";

test.describe("staff sign-up card stays in place as the document arrives", () => {
  test.use({ viewport: ENTRANCE_VIEWPORT });

  test("ten loads over slow 4G record zero layout shifts", async ({ page, context }) => {
    test.setTimeout(120_000);
    await recordLayoutShifts(context);
    await expectEntranceDrawnWithoutShift(page, PATH, 10);
  });
});
