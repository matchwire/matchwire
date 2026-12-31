import { createHash, randomUUID } from "node:crypto";
import { type BrowserContext, expect, type Route, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { ageVerification, E2E_PASSWORD, signIn, signOutViaShell } from "../helpers/session";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

/** Force the active phone-verification request's code (sha256(`${id}:${code}`)). */
async function forcePhoneCode(email: string, code: string): Promise<void> {
  await withDb(async (client) => {
    const row = (
      await client.query<{ id: string }>(
        `SELECT r.id FROM phone_verification_requests r
           JOIN persons p ON p.id = r.person_id
          WHERE p.email = $1 AND r.consumed_at IS NULL`,
        [email],
      )
    ).rows[0];
    if (row === undefined) throw new Error("no active phone verification request");
    const hash = createHash("sha256").update(`${row.id}:${code}`).digest("hex");
    await client.query("UPDATE phone_verification_requests SET code_hash = $2 WHERE id = $1", [
      row.id,
      hash,
    ]);
  });
}

/**
 * The challenge behind a context's pending cookie: better-auth's signed
 * `two_factor` value, `<pendingId>.<signature>`. Scoping the code rows to it
 * keeps the count clear of other workers' sign-ins.
 */
async function pendingIdOf(context: BrowserContext): Promise<string> {
  const cookie = (await context.cookies()).find((each) => each.name.endsWith("two_factor"));
  if (cookie === undefined) throw new Error("no pending two_factor cookie");
  const value = decodeURIComponent(cookie.value);
  return value.slice(0, value.lastIndexOf("."));
}

/** Codes sent for one challenge, open windows only. */
async function challengeCodeRows(pendingId: string): Promise<number> {
  return withDb(async (client) => {
    const result = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM candidate_auth_verifications
        WHERE identifier = $1 AND expires_at > now()`,
      [`2fa-otp-${pendingId}`],
    );
    return Number(result.rows[0]?.n ?? 0);
  });
}

/**
 * Force one challenge's live code (better-auth's hashed storeOTP) to a known
 * value. Scoped to the challenge: a parallel worker's sign-in has its own
 * live code, and forcing "the latest" one would move a code another test is
 * about to type.
 */
async function forceChallengeCode(pendingId: string, code: string): Promise<void> {
  const hashed = createHash("sha256").update(code).digest("base64url");
  await withDb(async (client) => {
    const updated = await client.query(
      `UPDATE candidate_auth_verifications SET value = $1
        WHERE identifier = $2 AND expires_at > now()`,
      [`${hashed}:0`, `2fa-otp-${pendingId}`],
    );
    if (updated.rowCount === 0) throw new Error("no live code for this challenge");
  });
}

/** Deliver a 6-digit code as one paste into a 6-box OTP input (D-024). */
async function pasteOtp(boxes: import("@playwright/test").Locator, code: string): Promise<void> {
  await boxes.first().evaluate((el, value) => {
    const dt = new DataTransfer();
    dt.setData("text", value);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
  }, code);
  const lastDigit = code[code.length - 1] ?? "";
  await expect(boxes.last()).toHaveValue(lastDigit);
}

test("After sign-in, starting security setup opens the phone step and focuses its heading without another password prompt", async ({
  page,
}) => {
  const email = `onb2fa-recent-${randomUUID().slice(0, 8)}@example.com`;
  await signIn(page, email, "Jamie Lane", { onboarded: false });
  await page.goto("/security-setup");
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  const start = page.getByTestId("security-setup-2fa-start");
  await expect(start).toBeVisible();
  await expect(page.getByTestId("security-setup-2fa-password")).toHaveCount(0);
  await expect(page.getByTestId("security-setup-2fa-passwordless-note")).toHaveCount(0);
  await start.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("security-setup-2fa-input-stage")).toBeVisible();
  // The seat a person with no password lands on (D-411, D-414).
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("security-setup-2fa-country")).toBeFocused();
});

test("Enabling SMS during onboarding hides Skip and continues through profile completion", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `onb2fa-${suffix}@example.com`;
  await signIn(page, email, "Chris Lane", { onboarded: false });

  // A candidate who just signed in can start 2FA without a password
  // field. The sheet also offers skip and sign-out (D-019/D-020).
  await page.goto("/security-setup");
  await expect(page).toHaveURL(/\/security-setup$/);
  await expect(page.getByTestId("security-setup-account")).toHaveText(email);
  await expect(page.getByTestId("security-setup-skip-block")).toBeVisible();
  await expect(page.getByTestId("security-setup-signout")).toBeVisible();
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  const start = page.getByTestId("security-setup-2fa-start");
  // Drawn while the session was recent, sent after it was not: the
  // start is refused under the field the answer draws, the focus in it.
  await expect(page.getByTestId("security-setup-2fa-password")).toHaveCount(0);
  await ageVerification("candidate", email);
  await start.focus();
  await page.keyboard.press("Enter");
  const password = page.getByTestId("security-setup-2fa-password");
  await expect(page.getByTestId("security-setup-2fa-password-error")).toHaveText(
    "Some time has passed. Enter your current password to continue.",
  );
  await expect(password).toBeFocused();
  await expect(page.getByTestId("security-setup-error")).toHaveCount(0);
  await expect(page.getByTestId("security-setup-2fa-input-stage")).toHaveCount(0);
  await password.fill(`${E2E_PASSWORD}-wrong`);
  await start.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("security-setup-error")).toBeVisible();
  await expect(start).toBeEnabled();
  await expect(start).toBeFocused();
  await page.getByTestId("security-setup-2fa-password").fill(E2E_PASSWORD);
  await start.focus();
  await page.keyboard.press("Enter");

  // Input stage: the same shared anatomy as settings (switch default ON).
  await expect(page.getByTestId("security-setup-2fa-input-stage")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("security-setup-2fa-country")).toBeFocused();
  await expect(page.getByTestId("security-setup-2fa-contact-use")).toBeChecked();
  await page.getByTestId("security-setup-2fa-number-input").fill("9012345678");
  const sheetHeading = page.getByRole("heading", { level: 1, name: "Account setup" });
  await page.getByTestId("security-setup-2fa-send-code").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("security-setup-2fa-code-stage")).toBeVisible();
  await expect(sheetHeading).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Resend" })).toBeFocused();
  // copy-free: the formatted phone number comes from the test input.
  await expect(page.getByTestId("security-setup-2fa-sent-to")).toContainText("+81 9012345678");
  await expect(page.getByTestId("security-setup-2fa-code-remaining")).toContainText("left");

  // Activation: the completion face owns the card — show-once codes, the
  // skip block is GONE, and the one solid Next moves the walk on (D-021).
  await forcePhoneCode(email, "123456");
  const boxes = page.getByTestId("security-setup-2fa-code").locator("input");
  await pasteOtp(boxes, "123456");
  // The activation is sent from script and skips the reload behind its
  // answer: the one send of this page in that shape.
  await page.getByTestId("security-setup-2fa-activate").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("security-setup-2fa-activated")).toContainText(
    "Two-factor authentication enabled.",
  );
  await expect(sheetHeading).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Copy codes" })).toBeFocused();
  const codesText = (await page.getByTestId("security-setup-backup-codes").textContent()) ?? "";
  expect(codesText.split(/\s+/).filter((entry) => entry.length > 0).length).toBe(10);
  await expect(page.getByTestId("security-setup-skip-block")).toHaveCount(0);
  await expect(page.getByTestId("security-setup-skip")).toHaveCount(0);
  await page.getByTestId("security-setup-next").click();
  await expect(page).toHaveURL(/\/profile$/);

  // The sheet is spent for this account: 2FA-enabled arrivals bounce to the
  // home (then /profile before onboarding completes), and a carried
  // destination rides through the bounce…
  await page.goto("/security-setup");
  await expect(page).toHaveURL(/\/profile$/);
  await page.goto("/security-setup?returnTo=%2Fconditions");
  await expect(page).toHaveURL(/\/conditions$/);

  // …and the completion POST still owns the onboarded stamp (the sheet
  // never touches it); the onboarded bounce goes to the same destination.
  await page.goto("/ready");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("onboarding-ready-home").click();
  await expect(page).toHaveURL("/");
  await page.goto("/security-setup");
  await expect(page).toHaveURL("/");
});

test("A candidate enables SMS, signs in by SMS and backup code, then removes the phone to disable two-factor authentication (D-015)", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `sms2fa-${suffix}@example.com`;
  await signIn(page, email, "Terry Lane");

  // After sign-in the unconfigured section offers only the start action (D-026).
  await page.goto("/privacy?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("security-section-2fa")).toContainText(
    "Two-factor authentication (SMS)",
  );
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Not set up");
  // The candidate surface carries NO authenticator-app enrollment (D-017).
  await expect(page.getByTestId("security-totp-qr")).toHaveCount(0);
  await expect(page.getByTestId("security-2fa-start")).toBeVisible();
  await expect(page.getByTestId("security-2fa-password")).toHaveCount(0);
  await page.getByTestId("security-2fa-start").click();

  // The contact switch starts on (D-013).
  await expect(page.getByTestId("security-2fa-input-stage")).toBeVisible();
  await expect(page.getByTestId("security-2fa-contact-use")).toBeChecked();
  await page.getByTestId("security-2fa-number-input").fill("9012345678");
  await page.getByTestId("security-2fa-send-code").click();
  await expect(page.getByTestId("security-2fa-code-stage")).toBeVisible();
  // copy-free: the formatted phone number comes from the test input.
  await expect(page.getByTestId("security-2fa-sent-to")).toContainText("+81 9012345678");
  await expect(page.getByTestId("security-2fa-code-remaining")).toContainText("left");

  // An incorrect code shows the standard error.
  await forcePhoneCode(email, "123456");
  const enrollBoxes = page.getByTestId("security-2fa-code").locator("input");
  await enrollBoxes.first().click();
  await page.keyboard.type("999999"); // auto-advance walks the six boxes
  await page.getByTestId("security-2fa-activate").click();
  await expect(page.getByTestId("security-error")).toContainText(
    "The verification code is incorrect.",
  );

  // Successful verification shows backup codes only once (D-021).
  await pasteOtp(enrollBoxes, "123456");
  await page.getByTestId("security-2fa-activate").click();
  await expect(page.getByTestId("security-2fa-activated")).toContainText(
    "Two-factor authentication enabled.",
  );
  await expect(page.getByTestId("security-backup-block")).toContainText(
    "Backup codes are for signing in when you cannot receive SMS",
  );
  const codesText = (await page.getByTestId("security-backup-codes").textContent()) ?? "";
  const backupCodes = codesText.split(/\s+/).filter((entry) => entry.length > 0);
  expect(backupCodes.length).toBe(10);
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Enabled");
  // The completion face owns the section: no disable verb beneath the codes.
  await expect(page.getByTestId("security-2fa-disable")).toHaveCount(0);
  // Reopening the section shows the option to disable it.
  await page.reload();
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Enabled");
  await expect(page.getByTestId("security-2fa-disable")).toBeVisible();

  // Sign out and complete the SMS challenge (R6/R7).
  // The settings dialog is modal and intercepts the shell header's pointer
  // events (CI's viewport keeps it over the trigger) — leave it first.
  await page.goto("/profile");
  await expect(page.getByTestId("settings-modal")).toHaveCount(0);
  await signOutViaShell(page);
  await page.goto("/signin");
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("signin-email").fill(email);
  const signInHand = page.getByTestId("signin-submit");
  await page.getByTestId("signin-password").fill(`${E2E_PASSWORD}-wrong`);
  await signInHand.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("signin-error")).toBeVisible();
  await expect(signInHand).toBeEnabled();
  await expect(signInHand).toBeFocused();
  // The send cut off on the wire: the same hand, pressable, keeps the focus.
  let cutCount = 0;
  const cutPosts = (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    cutCount += 1;
    return route.abort("failed");
  };
  await page.route(/\/signin\.data/, cutPosts);
  await signInHand.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => cutCount).toBe(1);
  await expect(signInHand).not.toHaveAttribute("aria-busy", "true");
  await expect(signInHand).toBeEnabled();
  await expect(signInHand).toBeFocused();
  await page.unroute(/\/signin\.data/, cutPosts);
  expect(cutCount).toBe(1);
  // Through, with the answer held 0.3 s so the navigation scrim takes the
  // focus on the way: the challenge replaces the form on the same URL, the
  // landing waits the scrim out and puts the focus on the heading; the next
  // Tab is the code's first box. One POST leaves.
  let signInPosts = 0;
  const slowPosts = async (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    signInPosts += 1;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return route.fallback();
  };
  await page.route(/\/signin\.data/, slowPosts);
  await page.getByTestId("signin-password").fill(E2E_PASSWORD);
  await signInHand.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("navigation-progress")).toBeVisible();
  await expect(page.getByTestId("signin-sms-code")).toBeVisible();
  await expect(page.getByTestId("navigation-progress")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Confirm your login" })).toBeFocused();
  expect(signInPosts).toBe(1);
  await page.unroute(/\/signin\.data/, slowPosts);
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("signin-sms-code").locator("input").first()).toBeFocused();
  // Only the last four digits appear in the HTML (R7).
  // copy-free: sentToMasked includes the last four digits of the seeded phone.
  await expect(page.getByTestId("signin-sms-sent-to")).toContainText("ending in 5678");
  expect(await page.content()).not.toContain("+819012345678");
  await expect(page.getByTestId("signin-sms-remaining")).toContainText("left");
  await forceChallengeCode(await pendingIdOf(page.context()), "654321");
  const challengeBoxes = page.getByTestId("signin-sms-code").locator("input");
  const smsHand = page.getByTestId("signin-sms-submit");
  await pasteOtp(challengeBoxes, "111111");
  await smsHand.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("signin-error")).toBeVisible();
  await expect(smsHand).toBeFocused();
  await expect(page.getByTestId("signin-sms-resend")).not.toHaveAttribute("aria-busy", "true");
  await pasteOtp(challengeBoxes, "654321");
  await page.getByTestId("signin-sms-submit").click();
  await expect(page).toHaveURL("/");

  // A backup code signs in. That a used one is refused is held by
  // `candidate-two-factor.integration.test.ts` in apps/web.
  await signOutViaShell(page);
  // A further password sign-in of the scenario: from an address of its own.
  await isolateRateLimitBucket(page);
  await page.goto("/signin");
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(E2E_PASSWORD);
  await page.getByTestId("signin-submit").click();
  await expect(page.getByTestId("signin-sms-code")).toBeVisible();
  await page.getByTestId("signin-use-backup-code").click();
  const backupCode = backupCodes[0] ?? "";
  await page.getByTestId("signin-backup-code").fill(backupCode);
  await page.getByTestId("signin-backup-submit").click();
  await expect(page).toHaveURL("/");

  // Removal warns about disabling two-factor authentication and requires the current password (D-015).
  // Right after a sign-in too: deleting the number turns two-factor off,
  // which asks even a recent session (docs/decisions/0273, decision 8).
  await page.goto("/privacy?settings=account");
  await expect(page.getByTestId("phone-registered-row")).toBeVisible();
  await page.getByTestId("phone-delete-start").click();
  await expect(page.getByTestId("settings-modal")).toContainText(
    "Delete your phone number? This also turns off two-factor authentication.",
  );
  const deletePassword = page.getByTestId("phone-delete-password");
  await expect(deletePassword).toBeVisible();
  await deletePassword.fill("wrong password");
  await page.getByTestId("phone-delete-confirm").click();
  await expect(page.getByTestId("phone-delete-password-error")).toHaveText(
    "The current password is incorrect.",
  );
  await expect(deletePassword).toBeFocused();
  await expect(page.getByTestId("phone-error")).toHaveCount(0);
  await expect(page.getByTestId("phone-registered-row")).toBeVisible();
  await deletePassword.fill(E2E_PASSWORD);
  await page.getByTestId("phone-delete-confirm").click();
  await expect(page.getByTestId("phone-input-stage")).toBeVisible();
  await expect(deletePassword).toHaveCount(0);
  await page.goto("/privacy?settings=security");
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Not set up");
});

test("Without JavaScript a candidate signs in with the initial SMS or a backup code", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const email = `nojs2fa-${randomUUID().slice(0, 8)}@example.com`;
  await signIn(page, email, "Casey Lane");

  await page.goto("/privacy?settings=security");
  await expect(page.getByTestId("security-2fa-start")).toBeVisible();
  await page.getByTestId("security-2fa-start").click();
  await page.getByTestId("security-2fa-number-input").fill("9012345678");
  await page.getByTestId("security-2fa-send-code").click();
  await expect(page.getByTestId("security-2fa-code-stage")).toBeVisible();
  await forcePhoneCode(email, "123456");
  // On a loaded machine a code pasted soon after the stage appears was
  // measured lost twice, once after the activation had turned pressable (the
  // six boxes empty again): paste and press until the activation is through.
  const activated = page.getByTestId("security-2fa-activated");
  await expect(async () => {
    if (await activated.isVisible()) return;
    await pasteOtp(page.getByTestId("security-2fa-code").locator("input"), "123456");
    await page.getByTestId("security-2fa-activate").click({ timeout: 2_000 });
    await expect(activated).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
  const codesText = (await page.getByTestId("security-backup-codes").textContent()) ?? "";
  const backupCode = codesText.split(/\s+/).find((entry) => entry.length > 0) ?? "";

  const noScript = async (walk: (context: BrowserContext) => Promise<void>) => {
    const context = await browser.newContext({ locale: "en-US", javaScriptEnabled: false });
    await isolateRateLimitBucket(context);
    try {
      await walk(context);
    } finally {
      await context.close();
    }
  };
  const passwordSend = async (context: BrowserContext) => {
    const nojs = await context.newPage();
    await nojs.goto("/signin");
    await nojs.getByTestId("signin-email").fill(email);
    await nojs.getByTestId("signin-password").fill(E2E_PASSWORD);
    await nojs.getByTestId("signin-submit").click();
    await expect(nojs.getByRole("heading", { level: 1, name: "Confirm your login" })).toBeVisible();
    return nojs;
  };

  // The pending challenge sends one SMS on arrival.
  await noScript(async (context) => {
    const nojs = await passwordSend(context);
    // copy-free: sentToMasked includes the last four digits of the seeded phone.
    await expect(nojs.getByTestId("signin-sms-sent-to")).toContainText("ending in 5678");
    await expect(nojs.getByTestId("signin-sms-remaining")).toContainText("left");
    const pendingId = await pendingIdOf(context);
    expect(await challengeCodeRows(pendingId)).toBe(1);
    const boxes = nojs.getByTestId("signin-sms-code").locator("input");
    const submit = nojs.getByTestId("signin-sms-submit");
    await expect(submit).toBeEnabled();
    // A code short of six digits takes the server's refusal on the same face.
    await boxes.first().fill("1");
    await submit.click();
    await expect(nojs.getByTestId("signin-error")).toBeVisible();
    await expect(nojs.getByTestId("signin-sms-code")).toBeVisible();
    // Six plain boxes, one digit each, sent joined.
    await forceChallengeCode(pendingId, "654321");
    for (const [index, digit] of [..."654321"].entries()) await boxes.nth(index).fill(digit);
    await nojs.getByTestId("signin-sms-submit").click();
    await expect(nojs).toHaveURL("/");
  });

  // Switching to a backup code via GET sends no new SMS.
  await noScript(async (context) => {
    const nojs = await passwordSend(context);
    const pendingId = await pendingIdOf(context);
    expect(await challengeCodeRows(pendingId)).toBe(1);
    await nojs.getByTestId("signin-use-backup-code").click();
    await expect(nojs).toHaveURL("/signin?method=backup-code");
    await expect(nojs.getByTestId("signin-sms-code")).toHaveCount(0);
    expect(await challengeCodeRows(pendingId)).toBe(1);
    // Back to the SMS code and over again: still the one open window.
    await nojs.getByTestId("signin-use-sms").click();
    // A GET form with no field to send leaves a bare `?`.
    await expect(nojs).toHaveURL(/\/signin\??$/);
    await expect(nojs.getByTestId("signin-sms-code")).toBeVisible();
    await nojs.getByTestId("signin-use-backup-code").click();
    expect(await challengeCodeRows(pendingId)).toBe(1);
    await nojs.getByTestId("signin-backup-code").fill(backupCode);
    await nojs.getByTestId("signin-backup-submit").click();
    await expect(nojs).toHaveURL("/");
  });
});

test("Without JavaScript a candidate opts out of contact use and finishes setup through backup codes without signing out", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const email = `nojs-setup-${randomUUID().slice(0, 8)}@example.com`;
  await signIn(page, email, "Jordan Lane", { onboarded: false });
  // The session moves to a context that runs no script: every send below is
  // a page send, its action and loader in one request.
  const context = await browser.newContext({
    locale: "en-US",
    javaScriptEnabled: false,
    storageState: await page.context().storageState(),
  });
  try {
    const nojs = await context.newPage();
    await nojs.goto("/security-setup");
    // Signed in a moment ago: the start draws no password field.
    await nojs.getByTestId("security-setup-2fa-start").click();

    // The checkbox works without JavaScript.
    const contactUse = nojs.getByTestId("security-setup-2fa-contact-use");
    await expect(contactUse).toBeChecked();
    await nojs.getByTestId("security-setup-2fa-contact-use-target").click();
    await expect(contactUse).not.toBeChecked();
    await nojs.getByTestId("security-setup-2fa-number-input").fill("9012345678");
    await nojs.getByTestId("security-setup-2fa-send-code").click();

    // Resending and entering short or incorrect codes keep the code step visible.
    await expect(nojs.getByTestId("security-setup-2fa-code-stage")).toBeVisible();
    await nojs.getByTestId("security-setup-2fa-resend").click();
    await expect(nojs.getByTestId("security-setup-2fa-code-stage")).toBeVisible();
    // copy-free: the formatted phone number comes from the test input.
    await expect(nojs.getByTestId("security-setup-2fa-sent-to")).toContainText("+81 9012345678");
    await forcePhoneCode(email, "123456");
    const boxes = nojs.getByTestId("security-setup-2fa-code").locator("input");
    const activate = nojs.getByTestId("security-setup-2fa-activate");
    await expect(activate).toBeEnabled();
    await boxes.first().fill("1");
    await activate.click();
    await expect(nojs.getByTestId("security-setup-error")).toBeVisible();
    await expect(nojs.getByTestId("security-setup-2fa-code-stage")).toBeVisible();
    for (const [index, digit] of [..."000000"].entries()) await boxes.nth(index).fill(digit);
    await activate.click();
    await expect(nojs.getByTestId("security-setup-error")).toBeVisible();
    await expect(nojs.getByTestId("security-setup-2fa-code-stage")).toBeVisible();

    // Verification returns ten backup codes and refreshes the session.
    for (const [index, digit] of [..."123456"].entries()) await boxes.nth(index).fill(digit);
    await nojs.getByTestId("security-setup-2fa-activate").click();
    await expect(nojs).toHaveURL(/\/security-setup$/);
    await expect(nojs.getByTestId("security-setup-2fa-activated")).toContainText(
      "Two-factor authentication enabled.",
    );
    const codesText = (await nojs.getByTestId("security-setup-backup-codes").textContent()) ?? "";
    expect(codesText.split(/\s+/).filter((entry) => entry.length > 0).length).toBe(10);
    await expect(nojs.getByTestId("security-setup-skip-block")).toHaveCount(0);
    // The switch was turned off: the number is born auth-only (D-014).
    const contactUseStored = await withDb(async (client) => {
      const result = await client.query<{ phone_contact_use: boolean }>(
        "SELECT phone_contact_use FROM persons WHERE email = $1",
        [email],
      );
      return result.rows[0]?.phone_contact_use;
    });
    expect(contactUseStored).toBe(false);
    // Next runs on the new session: the home bounces the not-yet-onboarded
    // account to /profile rather than to the sign-in face.
    await nojs.getByTestId("security-setup-next").click();
    await expect(nojs).toHaveURL(/\/profile$/);
    // The sheet is spent: a later arrival steps aside, the codes gone.
    await nojs.goto("/security-setup");
    await expect(nojs).toHaveURL(/\/profile$/);
  } finally {
    await context.close();
  }
});
