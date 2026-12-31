import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { E2E_NOPIN_DATABASE_URL, withDbAt } from "../helpers/db";
import { isolateRateLimitBucket } from "../helpers/rate-limit";
import { E2E_PASSWORD } from "../helpers/session";

test("Without SMS the account tab hides the phone row and keeps the identity row", async ({
  page,
}) => {
  const email = `phone-degrade-${randomUUID().slice(0, 8)}@example.com`;
  // The sign-up is sent from an address of its own (helpers/rate-limit.ts).
  await isolateRateLimitBucket(page);
  await page.goto("/signin?mode=signup");
  await page.getByTestId("signup-email").fill(email);
  await page.getByTestId("signup-password").fill(E2E_PASSWORD);
  await page.getByTestId("signup-submit").click();
  await expect(page).toHaveURL(/\/profile$/);

  await page.goto("/conditions");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("onboarding-conditions-skip").click();
  await expect(page).toHaveURL(/\/ready$/);
  await page.goto("/security-setup");
  await expect(page).toHaveURL(/\/profile$/);
  await page.goto("/security-setup?returnTo=%2Fconditions");
  await expect(page).toHaveURL(/\/conditions$/);

  // The settings deep link assumes the onboarded state (the signIn helper's
  // stamp posture, against this lane's own database).
  await withDbAt(E2E_NOPIN_DATABASE_URL, (client) =>
    client.query(
      "UPDATE persons SET onboarded_at = now() WHERE email = $1 AND onboarded_at IS NULL",
      [email],
    ),
  );
  // Once onboarded the sheet is out of the walk entirely: a direct hit
  // bounces to the destination before the SMS question is even asked.
  await page.goto("/security-setup");
  await expect(page).toHaveURL("/");

  await page.goto("/profile?settings=account");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("account-email")).toHaveText(email);
  await expect(page.getByTestId("phone-settings")).toHaveCount(0);
  await expect(page.getByTestId("phone-input-stage")).toHaveCount(0);

  // The security tab omits the whole 2FA section for the
  // unenrolled — password and passkeys stand, the section leaves no trace.
  await page.goto("/profile?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("security-section-password")).toBeVisible();
  await expect(page.getByTestId("security-section-passkeys")).toBeVisible();
  await expect(page.getByTestId("security-section-2fa")).toHaveCount(0);

  // The notifications tab keeps the same degrade shape — with the
  // tap unset the SMS column leaves zero trace (no header, no cell, no note).
  await page.goto("/profile?settings=notifications");
  await expect(page.getByTestId("notifications-table")).toBeVisible();
  await expect(
    page.getByTestId("notifications-table").locator("th", { hasText: "SMS" }),
  ).toHaveCount(0);
  await expect(page.getByTestId("notification-toggle-interview_reminder-sms")).toHaveCount(0);
  await expect(page.getByTestId("sms-note-interview_reminder")).toHaveCount(0);
});
