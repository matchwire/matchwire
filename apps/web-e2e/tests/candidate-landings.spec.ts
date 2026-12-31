import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInBoth } from "../helpers/session";

test("With both sessions active, the calendar callback opens the candidate’s connection settings", async ({
  page,
}) => {
  await signInBoth(
    page,
    `landing-calendar-${randomUUID().slice(0, 8)}@example.com`,
    "Landing Calendar",
  );
  // The callback's candidate return, opened directly: the provider round trip is dark in e2e, and the
  // callback's `Location` itself is pinned by `calendar-connections.integration.test.ts`.
  await page.goto("/?settings=connections&calendar_error=denied");
  await expect(page.getByTestId("home-candidate")).toBeVisible();
  await expect(page.getByTestId("home-staff")).toHaveCount(0);
  // The e2e lane pins the calendar env dark (settings.spec.ts), so the banner itself never draws here;
  // the landing is the candidate's settings modal, open on the connections tab.
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("settings-tab-connections")).toHaveAttribute(
    "aria-selected",
    "true",
  );
});
