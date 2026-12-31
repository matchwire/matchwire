import { createHash, randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { generateSync } from "otplib";
import { E2E_ORG_SIGNUP_DATABASE_URL, E2E_PORT, withDbAt } from "../helpers/db";
import { expectFieldRefusal } from "../helpers/field-refusal";
import { rejectedTotpCode } from "../helpers/totp";

test.describe.configure({ mode: "serial" });

/** Seed the pending ledger row the way the application action would. */
async function seedPending(email: string, companyName: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await withDbAt(E2E_ORG_SIGNUP_DATABASE_URL, (client) =>
    client.query(
      `INSERT INTO org_signup_requests
         (company_name, founder_name, email, locale, token_hash, expires_at)
       VALUES ($1, $2, $3, 'en', $4, now() + interval '24 hours')`,
      [companyName, "Alex Woods", email, tokenHash],
    ),
  );
  return token;
}

async function expectEntranceHydrated(page: Page): Promise<void> {
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
}

test("Signup signs the founder in and requires TOTP before company setup and the ready screen", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const email = `founder-${Date.now()}@example.test`;
  const password = "founder-e2e-password-1";
  const token = await seedPending(email, "E2E Signup Inc.");

  // The emailed link: GET shows the application context + password form.
  await page.goto(`/org/signup/verify?token=${encodeURIComponent(token)}`);
  // copy-free: the company name comes from the pending signup.
  await expect(page.getByTestId("org-signup-verify-company")).toHaveText("E2E Signup Inc.");
  await expect(page.getByTestId("org-signup-verify-email")).toHaveText(email);
  // The form asks for the password alone (no consent box in any deployment,
  // ADR-0201). This lane runs MW_LEGAL_* UNSET, so no consent face exists
  // either: the URL assertion after the submit is the evidence that nothing
  // stops at /org/legal-notice — the configured arm lives on the legal lane.
  await page.getByTestId("org-signup-verify-password").fill(password);
  await page.getByTestId("org-signup-verify-password-confirm").fill(password);
  await page.getByTestId("org-signup-verify-submit").click();

  await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Fcompany$/);
  await expect(page.getByTestId("onboarding-2fa-lead")).toBeVisible();
  // The founder is the admin, so the waive escape hatch is offered.
  await expect(page.getByTestId("onboarding-2fa-waive")).toBeVisible();

  await expectEntranceHydrated(page);
  await expect(page.getByTestId("onboarding-2fa-start")).toBeVisible();
  await expect(page.getByTestId("onboarding-2fa-password")).toHaveCount(0);
  await page.getByTestId("onboarding-2fa-start").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("onboarding-totp-qr")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  // The gate surface shows the QR, the typed-key fallback (expanded here
  // because no-JS cannot open a Disclosure), and the backup codes to save
  // BEFORE activation redirects away.
  await expect(page.getByTestId("onboarding-totp-qr")).toBeVisible();
  await expect(page.getByTestId("onboarding-backup-codes")).toBeVisible();
  // The QR is an image with a name a screen reader can say.
  await expect(page.getByTestId("onboarding-totp-qr").getByRole("img")).toHaveAccessibleName(
    "QR code for two-factor authentication setup",
  );
  const qrAxe = await new AxeBuilder({ page }).withRules(["svg-img-alt", "image-alt"]).analyze();
  expect(qrAxe.violations).toEqual([]);
  const secret = (await page.getByTestId("onboarding-totp-secret").innerText()).replaceAll(" ", "");
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/i);

  // A rejected code keeps the SAME registration on screen: same QR, same
  // key, the same backup codes (already saved by a careful person), and the
  // error under the code field — not the page band, not the password step.
  const keyBefore = await page.getByTestId("onboarding-totp-secret").innerText();
  const qrBefore = await page.getByTestId("onboarding-totp-qr").innerHTML();
  const backupBefore = await page.getByTestId("onboarding-backup-codes").innerText();
  expect(backupBefore.trim().length).toBeGreaterThan(0);
  await page.getByTestId("onboarding-2fa-code").fill(rejectedTotpCode(secret));
  await page.getByTestId("onboarding-2fa-activate").click();
  const codeError = page.getByTestId("onboarding-2fa-code-error");
  await expect(codeError).toBeVisible();
  await expect(codeError).toHaveAttribute("role", "alert");
  await expect(codeError).toHaveText(
    "The verification code is incorrect. Enter the latest 6-digit code shown in your authenticator app.",
  );
  await expect(page.getByTestId("onboarding-error")).toHaveCount(0);
  await expect(page.getByTestId("onboarding-2fa-password")).toHaveCount(0);
  await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Fcompany$/);
  await expect(page.getByTestId("onboarding-totp-qr")).toBeVisible();
  expect(await page.getByTestId("onboarding-totp-qr").innerHTML()).toBe(qrBefore);
  await expect(page.getByTestId("onboarding-totp-secret")).toHaveText(keyBefore);
  expect(await page.getByTestId("onboarding-backup-codes").innerText()).toBe(backupBefore);

  // The same key still activates: nothing was re-issued.
  await page.getByTestId("onboarding-2fa-code").fill(generateSync({ secret }));
  await page.getByTestId("onboarding-2fa-activate").click();

  await expect(page).toHaveURL(/\/company$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  await expect(page.getByTestId("shell-steps")).toBeVisible();
  await expect(page.getByTestId("company-first-footer")).toBeVisible();

  await page.goto("/jobs");
  await expect(page).toHaveURL(/\/company\?returnTo=%2Fjobs$/);
  await expect(page.getByTestId("company-first-footer")).toBeVisible();

  // Step 2 via the footer hands the destination on; the explicit completion
  // POST lands there with normal navigation restored, and the button says it
  // continues rather than going home (D-220).
  await page.getByTestId("company-first-next").click();
  await expect(page).toHaveURL(/\/org\/ready\?returnTo=%2Fjobs$/);
  // One face for every visit (D-157): the completion heading, never a
  // first-visit-only mark.
  await expect(
    page.getByTestId("org-ready").getByRole("heading", { name: "You're ready", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("org-ready-home")).toHaveText("Continue");
  await page.getByTestId("org-ready-home").click();
  await expect(page).toHaveURL(/\/jobs$/);
  await expect(page.getByTestId("shell-nav")).toBeVisible();
  await expect(page.getByTestId("shell-steps")).toHaveCount(0);

  // The issuance is exactly one transaction's worth of rows.
  const issued = await withDbAt(E2E_ORG_SIGNUP_DATABASE_URL, (client) =>
    client.query(
      `SELECT o.name, o.require_staff_two_factor, m.role, u.email_verified
         FROM organizations o
         JOIN org_memberships m ON m.organization_id = o.id
         JOIN staff_auth_users u ON u.organization_id = o.id
        WHERE u.email = $1`,
      [email],
    ),
  );
  expect(issued.rows).toHaveLength(1);
  expect(issued.rows[0]).toMatchObject({
    name: "E2E Signup Inc.",
    require_staff_two_factor: true,
    role: "admin",
    email_verified: true,
  });
});

/**
 * After the password is set (ADR-0263), the move to `/org`
 * reads the staff shell and the home page in two requests — the shell has a
 * `clientLoader` of its own — and both redirect: the shell to the company
 * step, the home to the 2FA setup. Whichever answer arrives last, the move
 * follows the shell's, as opening `/org` does: the 2FA setup carries the
 * company step back. Each walk holds one of the two answers back.
 */
for (const held of ["layouts/staff-shell", "routes/org-home"]) {
  test(`After password entry the layout redirects to company details even when ${held} responds late on /org`, async ({
    page,
  }) => {
    const email = `split-${held.replace("/", "-")}-${Date.now()}@example.test`;
    const password = "founder-split-password-1";
    const token = await seedPending(email, "Split Reads Inc.");
    await page.goto(`/org/signup/verify?token=${encodeURIComponent(token)}`);
    await expectEntranceHydrated(page);
    const reads: string[] = [];
    await page.route(/\/org\.data\?/, async (route) => {
      const routes = new URL(route.request().url()).searchParams.get("_routes") ?? "";
      reads.push(routes);
      if (routes === held) await new Promise((resolve) => setTimeout(resolve, 1_500));
      await route.continue();
    });
    await page.getByTestId("org-signup-verify-password").fill(password);
    await page.getByTestId("org-signup-verify-password-confirm").fill(password);
    await page.getByTestId("org-signup-verify-submit").click();

    await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Fcompany$/);
    await expect(page.getByTestId("onboarding-2fa-lead")).toBeVisible();
    // The move did split, and the held answer was one of its reads.
    expect([...reads].sort()).toEqual(["layouts/staff-shell", "routes/org-home"]);
  });
}

test("The signup form renders and shows client validation and submission failures (OQ4)", async ({
  page,
}) => {
  await page.goto("/org/signup");
  await expect(page.getByTestId("org-signup-company")).toBeVisible();
  await expect(page.getByTestId("org-signup-founder")).toBeVisible();
  await expect(page.getByTestId("org-signup-email")).toBeVisible();

  // Client validation: an empty submit never leaves the browser — the
  // app's own sentence under the field, not the browser's (D-216 (g)).
  await expectEntranceHydrated(page);
  await page.getByTestId("org-signup-submit").click();
  await expectFieldRefusal(
    page.getByTestId("org-signup-company"),
    page.getByTestId("org-signup-company-error"),
    "Enter the company name.",
    { focused: false },
  );
  await expect(page.getByTestId("org-signup-error-summary")).toBeFocused();
  await expect(page.getByTestId("org-signup-sent")).toHaveCount(0);

  // A real submission on this lane hits the dummy SMTP (nothing listens on
  // port 1): the OQ4 posture renders a retryable error and rolls the
  // ledger row back instead of claiming success.
  const email = `walk-${Date.now()}@example.test`;
  await page.getByTestId("org-signup-company").fill("Failed Submission Inc.");
  await page.getByTestId("org-signup-founder").fill("Taylor Reed");
  await page.getByTestId("org-signup-email").fill(email);
  const send = page.getByTestId("org-signup-submit");
  await send.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("org-signup-error")).toBeVisible();
  await expect(send).toBeEnabled();
  await expect(send).toBeFocused();
  const rows = await withDbAt(E2E_ORG_SIGNUP_DATABASE_URL, (client) =>
    client.query("SELECT 1 FROM org_signup_requests WHERE email = $1", [email]),
  );
  expect(rows.rows).toHaveLength(0);
});

test("Enabled signup links from login while the disabled deployment hides the link and returns 404", async ({
  page,
}) => {
  // Enabled: /org/signin advertises the entrance and it walks.
  await page.goto("/org/signin");
  await expect(page.getByTestId("org-signin-to-signup")).toBeVisible();
  await page.getByTestId("org-signin-to-signup").click();
  await expect(page).toHaveURL(/\/org\/signup$/);
  await expect(page.getByTestId("org-signup-company")).toBeVisible();

  // Disabled deploy (the pinned lane, flag unset): both routes 404 exactly
  // like the catch-all, and the sign-in page carries no link. GET-only —
  // safe against the pinned chain running in parallel.
  await page.goto(`http://localhost:${E2E_PORT}/org/signup`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.goto(`http://localhost:${E2E_PORT}/org/signup/verify?token=whatever`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.goto(`http://localhost:${E2E_PORT}/org/signin`);
  await expect(page.getByTestId("org-signin-email")).toBeVisible();
  await expect(page.getByTestId("org-signin-to-signup")).toHaveCount(0);
});
