import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { ageVerification, E2E_PASSWORD, signIn } from "../helpers/session";

/** Chromium's CDP virtual authenticator, answering the ceremony without a human. */
async function addVirtualAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

async function storedPasskeys(email: string): Promise<number> {
  return await withDb(async (client) =>
    Number(
      (
        await client.query<{ count: string }>(
          `SELECT count(*) AS count FROM candidate_auth_passkeys p
             JOIN candidate_auth_users u ON u.id = p.user_id
            WHERE u.email = $1`,
          [email],
        )
      ).rows[0]?.count ?? 0,
    ),
  );
}

/** Every candidate session of the email made two days ago: past the library's old one-day line. */
async function makeSessionsTwoDaysOld(email: string): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `UPDATE candidate_auth_sessions SET created_at = now() - interval '2 days'
        WHERE user_id IN (SELECT id FROM candidate_auth_users WHERE email = $1)`,
      [email],
    );
  });
}

async function openSecurityTab(page: Page): Promise<void> {
  await page.goto("/privacy?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("passkey-empty")).toBeVisible();
}

test("A recently signed-in candidate adds a passkey without another prompt", async ({ page }) => {
  const email = `passkey-recent-${randomUUID().slice(0, 8)}@example.com`;
  await addVirtualAuthenticator(page);
  await signIn(page, email, "Riley Key");
  await openSecurityTab(page);
  await expect(page.getByTestId("security-passkey-password")).toHaveCount(0);

  await page.getByTestId("passkey-add").click();
  await expect(page.getByTestId("passkey-add-message")).toHaveText("Passkey added.");
  await expect(page.getByTestId("passkey-list").locator("li")).toHaveCount(1);
  expect(await storedPasskeys(email)).toBe(1);
});

test("A candidate with a two-day-old session enters the current password inline to add a passkey", async ({
  page,
}) => {
  const email = `passkey-aged-${randomUUID().slice(0, 8)}@example.com`;
  await addVirtualAuthenticator(page);
  await signIn(page, email, "Morgan Key");
  await makeSessionsTwoDaysOld(email);
  await ageVerification("candidate", email);
  await openSecurityTab(page);

  const password = page.getByTestId("security-passkey-password");
  await expect(password).toBeVisible();
  await expect(page.getByTestId("security-section-passkeys")).toContainText(
    "Some time has passed. Enter your current password to continue.",
  );
  await password.fill(E2E_PASSWORD);
  await page.getByTestId("passkey-add").click();
  await expect(page.getByTestId("passkey-add-message")).toHaveText("Passkey added.");
  await expect(page.getByTestId("passkey-list").locator("li")).toHaveCount(1);
  // The accepted password made the session recent again: the field is gone.
  await expect(password).toHaveCount(0);
  expect(await storedPasskeys(email)).toBe(1);
});
