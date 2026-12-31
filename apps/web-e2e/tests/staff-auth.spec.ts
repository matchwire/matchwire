import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { type CDPSession, expect, type Page, test } from "@playwright/test";
import { generateSync } from "otplib";
import { expectStripBelowRowText, rowGeometry } from "../helpers/confirm-strip";
import { pinnedDatabaseUrl, withDb } from "../helpers/db";
import {
  ageVerification,
  E2E_PASSWORD,
  E2E_STAFF_PASSWORD,
  personByEmail,
  seedStaffAccount,
  seedStaffInvitation,
  signInBoth,
  signInStaff,
} from "../helpers/session";
import { expectHeadingOutline } from "../helpers/heading-outline";
import { rejectedTotpCode } from "../helpers/totp";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

/**
 * Staff-realm journey: invitation → acceptance →
 * /org/signin (password), TOTP registration + the code step on the next
 * sign-in, passkey registration + passkey sign-in (CDP virtual
 * authenticator, Chromium), and the realm-separated signout. Employer-surface
 * authorization is covered separately; this suite proves the realm itself.
 *
 * The 2FA and passkey tests open the security tab of the staff settings
 * modal (`/org?settings=security`). The old `/org/security` URL redirects
 * there. The modal test checks the menu entry, tab navigation, Escape
 * and the full-screen layout at 375px.
 */

async function seedMembership(
  organizationId: string,
  personId: string,
  role: string,
): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      // The sign-in helpers already seat every staff as a `member`, so this is
      // a role UPGRADE — DO UPDATE, never a bare insert.
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, $3, now())
       ON CONFLICT (organization_id, person_id) DO UPDATE SET role = EXCLUDED.role`,
      [organizationId, personId, role],
    );
  });
}

/** Page-scoped scrim counter — a true navigation would reset it to undefined. */
async function armScrimCounter(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as { __scrimCount?: number }).__scrimCount = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const hasScrim =
            node instanceof HTMLElement &&
            (node.matches('[data-testid="navigation-progress"]') ||
              node.querySelector('[data-testid="navigation-progress"]') !== null);
          if (hasScrim) {
            (window as { __scrimCount?: number }).__scrimCount =
              ((window as { __scrimCount?: number }).__scrimCount ?? 0) + 1;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

/** The staff session cookie's VALUE — rotation must change it. */
async function staffSessionCookie(page: Page): Promise<string | undefined> {
  return (await page.context().cookies()).find(
    (cookie) => cookie.name.startsWith("mw-staff") && cookie.name.endsWith("session_token"),
  )?.value;
}

async function staffSessionCount(email: string): Promise<number> {
  return await withDb(
    async (client) =>
      (
        await client.query(
          `SELECT count(*) AS count FROM staff_auth_sessions s
             JOIN staff_auth_users u ON u.id = s.user_id
            WHERE u.email = $1 AND s.expires_at > now()`,
          [email],
        )
      ).rows[0]?.count,
  ).then(Number);
}

/** Sign in the admin in both realms, then invite and accept a staff account. */
async function provisionStaff(
  page: Page,
  suffix: string,
): Promise<{ email: string; password: string }> {
  const adminEmail = `staff-admin-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Staff Suite Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembership(admin.organizationId, admin.id, "admin");

  const staffEmail = `staff-user-${suffix}@example.com`;
  const staffPassword = `staff-${E2E_PASSWORD}`;
  // The invitation is seeded directly (the URL no longer appears on the
  // members page, D-169; the modal walk itself is org.spec.ts's). The URL
  // carries the token in the query (D-232).
  const inviteUrl = await withDb((client) =>
    seedStaffInvitation(client, {
      email: staffEmail,
      role: "member",
      invitedByPersonId: admin.id,
    }),
  );

  // Drop the admin's staff session first — the session the creation mints
  // must be the invitee's own (D-214).
  await page.request.post("/org/signout", { form: {} });
  await page.goto(inviteUrl);
  await expectHeadingOutline(page);
  // The seat line names the role and the address; the form asks for the
  // name and password alone (no consent box in any deployment, ADR-0201).
  // This lane runs MW_LEGAL_* UNSET, so no consent face exists either: the
  // creation signs the member in and the shell gate walks them straight
  // onto /org/ready — nothing stops at /org/legal-notice, and nothing
  // passes through /org/signin (the configured arm lives on the legal lane).
  await expect(page.getByTestId("org-invite-context-role")).toHaveText("Member");
  await expect(page.getByTestId("org-invite-context-email")).toHaveText(staffEmail);
  await page.getByTestId("org-invite-name").fill("Staff User");
  await page.getByTestId("org-invite-password").fill(staffPassword);
  await page.getByTestId("org-invite-submit").click();
  await expect(page).toHaveURL(/\/org\/ready$/);
  // The creation's POST landed on another page: its h1 takes focus, so a
  // screen reader says where the person is.
  await expect(page.getByTestId("org-ready").getByRole("heading", { level: 1 })).toBeFocused();
  await expectHeadingOutline(page);
  // The journeys below sign in by password themselves — hand them a signed-out browser.
  await page.request.post("/org/signout", { form: {} });
  return { email: staffEmail, password: staffPassword };
}

/**
 * Seed an onboarded member's staff account directly, for the journeys whose
 * subject starts after the account exists — the invitation walk itself is
 * the staff journey's (provisionStaff above).
 */
async function seedOnboardedStaff(suffix: string): Promise<{ email: string; password: string }> {
  const email = `staff-user-${suffix}@example.com`;
  await withDb((client) => seedStaffAccount(client, email, "Staff User"));
  return { email, password: E2E_STAFF_PASSWORD };
}

/**
 * Chromium CDP virtual authenticator: resident key + user verification so
 * both the registration and the discoverable-credential sign-in resolve
 * without a human.
 */
async function addVirtualAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

/**
 * What the authenticator saved each credential's account as: the user name
 * and the display name a device shows when it lists its passkeys.
 */
async function savedAccountNames(
  cdp: CDPSession,
  authenticatorId: string,
): Promise<(string | undefined)[][]> {
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  return credentials.map((credential) => [credential.userName, credential.userDisplayName]);
}

/** Stored passkeys of one account in one realm's own credential table. */
async function passkeyCount(realm: "staff" | "candidate", email: string): Promise<number> {
  return await withDb(
    async (client) =>
      (
        await client.query(
          `SELECT count(*) AS count FROM ${realm}_auth_passkeys p
             JOIN ${realm}_auth_users u ON u.id = p.user_id
            WHERE u.email = $1`,
          [email],
        )
      ).rows[0]?.count,
  ).then(Number);
}

/** Stored names of one account's passkeys in one realm (null = no name). */
async function passkeyNames(realm: "staff" | "candidate", email: string): Promise<unknown[]> {
  return await withDb(async (client) =>
    (
      await client.query(
        `SELECT p.name FROM ${realm}_auth_passkeys p
             JOIN ${realm}_auth_users u ON u.id = p.user_id
            WHERE u.email = $1`,
        [email],
      )
    ).rows.map((row) => row.name),
  );
}

/**
 * The library's rename endpoint, asked directly with the page's own session
 * and origin: it answers like a path that does not exist, and the stored
 * name stays as it was. So do the account rename and the password change.
 */
async function expectPasskeyRenameClosed(page: Page, realm: "staff" | "candidate", email: string) {
  const before = await passkeyNames(realm, email);
  const id = await withDb(
    async (client) =>
      (
        await client.query(
          `SELECT p.id FROM ${realm}_auth_passkeys p
             JOIN ${realm}_auth_users u ON u.id = p.user_id
            WHERE u.email = $1`,
          [email],
        )
      ).rows[0]?.id,
  );
  expect(typeof id).toBe("string");
  const mount = realm === "staff" ? "/api/org-auth" : "/api/auth";
  const response = await page.request.post(`${mount}/passkey/update-passkey`, {
    headers: { origin: new URL(page.url()).origin },
    data: { id, name: "renamed from outside" },
  });
  // The closed-path list's own answer, not the library's "no such passkey".
  expect([response.status(), await response.text()]).toEqual([404, "Not Found"]);
  expect(await passkeyNames(realm, email)).toEqual(before);

  // The same answer from two of the endpoints the product only calls
  // server-side — the account's name and its password stay as they were.
  const account = await accountNameAndPassword(realm, email);
  for (const [path, data] of [
    ["/update-user", { name: "renamed from outside" }],
    ["/change-password", { currentPassword: "x", newPassword: "changed from outside" }],
  ] as const) {
    const closed = await page.request.post(`${mount}${path}`, {
      headers: { origin: new URL(page.url()).origin },
      data,
    });
    expect([path, closed.status(), await closed.text()]).toEqual([path, 404, "Not Found"]);
  }
  expect(await accountNameAndPassword(realm, email)).toEqual(account);
}

/** One account's stored name and credential hash in one realm. */
async function accountNameAndPassword(
  realm: "staff" | "candidate",
  email: string,
): Promise<unknown[]> {
  return await withDb(async (client) =>
    (
      await client.query(
        `SELECT u.name, a.password FROM ${realm}_auth_users u
             JOIN ${realm}_auth_accounts a ON a.user_id = u.id
            WHERE u.email = $1 AND a.provider_id = 'credential'`,
        [email],
      )
    ).rows.map((row) => [row.name, row.password]),
  );
}

/** A name no screen of the product would send — long enough to see in a row. */
const NAME_FROM_OUTSIDE = "x".repeat(5000);

/** The same for the request that starts a registration, where the name rides in the address. */
const START_NAME_FROM_OUTSIDE = "named-from-outside";

/**
 * Stands between the page and a registration's two requests — the one that
 * starts it and the one that completes it: records the `name` each carried
 * when it left the screen, in the order they left, and then sends a name of
 * its own on both — a client that is not the product.
 */
async function watchRegistrationNames(page: Page): Promise<unknown[]> {
  const sent: unknown[] = [];
  await page.unroute(isPasskeyRegisterOptions);
  await page.route(isPasskeyRegisterOptions, async (route) => {
    const url = new URL(route.request().url());
    sent.push(url.searchParams.get("name") ?? undefined);
    url.searchParams.set("name", START_NAME_FROM_OUTSIDE);
    await route.continue({ url: url.toString() });
  });
  await page.unroute(isPasskeyVerifyRegistration);
  await page.route(isPasskeyVerifyRegistration, async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sent.push(body.name);
    await route.continue({ postData: JSON.stringify({ ...body, name: NAME_FROM_OUTSIDE }) });
  });
  return sent;
}

const isPasskeyRegisterOptions = (url: URL) =>
  url.pathname.endsWith("/passkey/generate-register-options");
const isPasskeyVerifyRegistration = (url: URL) =>
  url.pathname.endsWith("/passkey/verify-registration");

async function staffSignInWithPassword(page: Page, email: string, password: string) {
  // A scenario signs in several times: each walk sends from an address of its own.
  await isolateRateLimitBucket(page);
  await page.goto("/org/signin");
  // Email-first: an unregistered-IdP domain falls through to the password step.
  await page.getByTestId("org-signin-email").fill(email);
  await page.getByTestId("org-signin-continue").click();
  await page.getByTestId("org-signin-password").fill(password);
  await page.getByTestId("org-signin-submit").click();
}

test("staff journey: invite → accept → password sign-in → TOTP registration → code-gated sign-in → realm-separated signout", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const staff = await provisionStaff(page, suffix);

  // Password sign-in establishes the staff session. An invitation-born
  // member is not yet onboarded, so the shell gate walks them onto
  // /org/ready; the footer POST completes onboarding and frees
  // navigation. Await each landing before moving on, or the goto aborts
  // the in-flight POST.
  await staffSignInWithPassword(page, staff.email, staff.password);
  await expect(page).toHaveURL(/\/org\/ready$/);
  await page.getByTestId("org-ready-home").click();
  await expect(page).toHaveURL("/org");
  // The tab as it is opened long after the sign-in: the start asks for the
  // password (docs/decisions/0273). The walk right after a sign-in, with no
  // field, is the backup-code journey below.
  await ageVerification("staff", staff.email);
  await page.goto("/org/security");
  await expect(page).toHaveURL("/org?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Not set up");
  expect(await staffSessionCount(staff.email)).toBeGreaterThanOrEqual(1);

  // The security verbs ride the fetcher rail: arm the scrim counter after
  // hydration and pin the URL — the whole 2FA registration must not
  // navigate, and the rotated session must land as a changed cookie value.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const securityUrl = page.url();
  const cookieBeforeActivate = await staffSessionCookie(page);
  expect(cookieBeforeActivate).toBeTruthy();

  // A wrong password on this hand asks for the password alone, so the
  // refusal names the password alone — not the sign-in sentence about an
  // email address nobody typed here.
  await page.getByTestId("security-2fa-password").fill(`${staff.password}-wrong`);
  await page.getByTestId("security-2fa-start").click();
  await expect(page.getByTestId("security-error")).toHaveText("The current password is incorrect.");

  // Register TOTP: password → QR + typed key → activate with a live code.
  // The QR block is the enrollment surface — no toast with it.
  await page.getByTestId("security-2fa-password").fill(staff.password);
  await page.getByTestId("security-2fa-start").click();
  await expect(page.getByTestId("security-totp-qr")).toBeVisible();
  await expect(page.getByTestId("security-error")).toHaveCount(0);
  // The QR is an image with a name a screen reader can say.
  await expect(page.getByTestId("security-totp-qr").getByRole("img")).toHaveAccessibleName(
    "QR code for two-factor authentication setup",
  );
  const qrAxe = await new AxeBuilder({ page }).withRules(["svg-img-alt", "image-alt"]).analyze();
  expect(qrAxe.violations).toEqual([]);
  // The codes are NOT here yet; they arrive with activation.
  await expect(page.getByTestId("security-backup-codes")).toBeHidden();
  await page.getByTestId("security-totp-manual-toggle").click();
  const secret = (await page.getByTestId("security-totp-secret").innerText()).replaceAll(" ", "");
  expect(secret.length).toBeGreaterThan(0);

  // A rejected code keeps the SAME registration on screen: same QR, same
  // key, the code field with what was typed, and the error under that
  // field — not in the page band, and not back at the password step (which
  // would mint a new secret and void the entry just added to the app).
  const keyBefore = await page.getByTestId("security-totp-secret").innerText();
  const qrBefore = await page.getByTestId("security-totp-qr").innerHTML();
  const rejectedCode = rejectedTotpCode(secret);
  await page.getByTestId("security-2fa-code").fill(rejectedCode);
  await page.getByTestId("security-2fa-activate").click();
  const codeError = page.getByTestId("security-2fa-code-error");
  await expect(codeError).toBeVisible();
  await expect(codeError).toHaveAttribute("role", "alert");
  await expect(codeError).toHaveText(
    "The verification code is incorrect. Enter the latest 6-digit code shown in your authenticator app.",
  );
  await expect(page.getByTestId("security-error")).toHaveCount(0);
  await expect(page.getByTestId("security-2fa-password")).toHaveCount(0);
  await expect(page.getByTestId("security-totp-qr")).toBeVisible();
  expect(await page.getByTestId("security-totp-qr").innerHTML()).toBe(qrBefore);
  await expect(page.getByTestId("security-totp-secret")).toHaveText(keyBefore);
  await expect(page.getByTestId("security-2fa-code")).toHaveValue(rejectedCode);
  await expect(page.getByTestId("security-2fa-code")).toHaveAttribute("aria-invalid", "true");
  expect(page.url()).toBe(securityUrl);

  // The same key still activates: nothing was re-issued.
  await page.getByTestId("security-2fa-code").fill(generateSync({ secret }));
  await page.getByTestId("security-2fa-activate").click();
  // The activation completes on the fetcher rail: the show-once codes land
  // on-page as the completion surface (no toast would compete with codes
  // that never come back), byte-identical URL, no scrim — and the
  // ROTATED session arrives as a changed cookie value on the fetcher
  // response (the cookie write is asynchronous; poll it).
  await expect(page.getByTestId("security-2fa-activated")).toBeVisible();
  await expect(page.getByTestId("security-backup-codes")).toBeVisible();
  const backupCodes = ((await page.getByTestId("security-backup-codes").textContent()) ?? "")
    .split("\n")
    .map((code) => code.trim())
    .filter((code) => code.length > 0);
  expect(backupCodes.length).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Enabled");
  await expect.poll(async () => await staffSessionCookie(page)).not.toBe(cookieBeforeActivate);
  expect(page.url()).toBe(securityUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  // The follow-up authenticated navigation runs on the NEW session.
  await page.goto("/org/security");
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Enabled");

  // Staff signout leaves the candidate session alive because the realms are disjoint.
  await page.request.post("/org/signout", { form: {} });
  await page.goto("/org/security");
  await expect(page).toHaveURL("/org/signin?returnTo=%2Forg%2Fsecurity");
  await page.goto("/profile");
  await expect(page).toHaveURL(/\/profile$/); // candidate session survives

  await page.goto("/org/security");
  await expect(page).toHaveURL("/org/signin?returnTo=%2Forg%2Fsecurity");
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("org-signin-email").fill(staff.email);
  await page.getByTestId("org-signin-continue").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("org-signin-password")).toBeFocused();
  await page.getByTestId("org-signin-password").fill(staff.password);
  await page.getByTestId("org-signin-submit").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("org-signin-totp-code")).toBeVisible();
  await expect(page.getByTestId("org-signin-totp-code")).toBeFocused();
  await expectHeadingOutline(page);
  await page.getByTestId("org-signin-totp-code").fill(rejectedTotpCode(secret));
  const totpHand = page.getByTestId("org-signin-totp-submit");
  await totpHand.focus();
  await page.keyboard.press("Enter");
  // The wrong-code refusal carries the real catalog string
  // (auth:errors.totpInvalid), not merely a visible banner.
  await expect(page.getByTestId("org-signin-error")).toHaveText(
    "The verification code is incorrect.",
  );
  await expect(totpHand).toBeEnabled();
  await expect(totpHand).toBeFocused();
  await page.getByTestId("org-signin-totp-code").fill(generateSync({ secret }));
  await page.getByTestId("org-signin-totp-submit").click();
  // Onboarding was completed on the first sign-in, so the restoration
  // completes THROUGH the 301: the modal deep link, open.
  await expect(page).toHaveURL("/org?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Enabled");

  // Password change rides the same rail and rotates the session the same
  // way: the in-modal completion Banner, changed cookie value, byte-identical
  // URL, no scrim, and the NEW session keeps authenticating.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const passwordUrl = page.url();
  const cookieBeforeChange = await staffSessionCookie(page);
  expect(cookieBeforeChange).toBeTruthy();
  const rotatedPassword = `rotated-${staff.password}`;
  await page.getByTestId("security-password-current").fill(staff.password);
  await page.getByTestId("security-password-new").fill(rotatedPassword);
  await expect(page.getByTestId("security-password-confirm")).toHaveCount(0);
  await page.getByTestId("security-password-change").click();
  await expect(page.getByTestId("security-password-changed")).toBeVisible();
  await expect.poll(async () => await staffSessionCookie(page)).not.toBe(cookieBeforeChange);
  expect(page.url()).toBe(passwordUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  await page.goto("/org/security");
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Enabled");
});

test("a signed-out staff settings deep link survives the /org/signin round-trip under /org", async ({
  page,
}) => {
  test.setTimeout(240_000);
  // Seed the account only: this browser holds NO session of either realm, so
  // the staff gate itself mints the returnTo (the root never does for staff).
  const email = `staff-deeplink-${randomUUID().slice(0, 8)}@example.com`;
  await withDb((client) => seedStaffAccount(client, email, "Deep Link Staff"));

  await page.goto("/org?settings=security");
  await expect(page).toHaveURL("/org/signin?returnTo=%2Forg%3Fsettings%3Dsecurity");
  await page.getByTestId("org-signin-email").fill(email);
  await page.getByTestId("org-signin-continue").click();
  await page.getByTestId("org-signin-password").fill(E2E_STAFF_PASSWORD);
  await page.getByTestId("org-signin-submit").click();

  await expect(page).toHaveURL("/org?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("security-2fa-status")).toBeVisible();
});

test("staff sign-in with a wrong password refuses and mints no session", async ({ page }) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `staff-wrong-password-${suffix}@example.com`;
  // Seed a real staff account (the seedMembership posture — provisioning
  // journeys live in the tests above), then drop the session the helper
  // established: the refusal must start signed out.
  await signInStaff(page, email, "Wrong Password Staff");
  await page.request.post("/org/signout", { form: {} });
  const sessionsBefore = await staffSessionCount(email);

  await page.goto("/org/signin");
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("org-signin-email").fill(email);
  await page.getByTestId("org-signin-continue").click();
  await page.getByTestId("org-signin-password").fill("definitely-not-the-password");
  const hand = page.getByTestId("org-signin-submit");
  await hand.focus();
  await page.keyboard.press("Enter");
  // The uniform credential refusal (auth:errors.invalidCredentials) on the
  // staff realm — same catalog string as the candidate realm — and no
  // session row appears.
  await expect(page.getByTestId("org-signin-error")).toHaveText(
    "Incorrect email address or password.",
  );
  await expect(hand).toBeEnabled();
  await expect(hand).toBeFocused();
  await expect(page).toHaveURL(/\/org\/signin$/);
  expect(await staffSessionCount(email)).toBe(sessionsBefore);
});

test("bootstrap-admin: the operator script mints the first admin, who signs in at /org/signin, lands on the staff home and reaches /org/profile", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `bootstrap-admin-${suffix}@example.com`;
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const stdout = execFileSync(
    "pnpm",
    ["--filter", "@matchwire/db", "bootstrap-admin", "--", "--email", email],
    { env: { ...process.env, DATABASE_URL: pinnedDatabaseUrl() }, cwd: repoRoot, encoding: "utf8" },
  );
  // The password appears only once in the command output.
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const headerIndex = lines.findIndex((line) => line.startsWith("initial password"));
  const password = headerIndex === -1 ? undefined : lines[headerIndex + 1];
  expect(password, `bootstrap-admin output:\n${stdout}`).toBeTruthy();

  await page.goto("/org/signin");
  await page.getByTestId("org-signin-email").fill(email);
  await page.getByTestId("org-signin-continue").click();
  await page.getByTestId("org-signin-password").fill(password as string);
  await page.getByTestId("org-signin-submit").click();
  await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Fcompany$/);

  const rotated = `rotated-${E2E_PASSWORD}`;
  await page.getByTestId("security-password-current").fill(password as string);
  await page.getByTestId("security-password-new").fill(rotated);
  await page.getByTestId("security-password-confirm").fill(rotated);
  await page.getByTestId("security-password-change").click();

  await expect(page).toHaveURL(/\/company$/);
  await expect(page.getByTestId("company-first-footer")).toBeVisible();
  await page.getByTestId("company-first-next").click();
  await expect(page).toHaveURL(/\/org\/ready$/);
  await page.getByTestId("org-ready-home").click();
  await expect(page).toHaveURL("/org");
  await expect(page.getByTestId("home-staff")).toBeVisible();
  await page.goto("/org/profile");
  await expect(page).toHaveURL(/\/org\/profile$/);
  await expect(page.getByTestId("org-rename-input")).toBeVisible();
});

test("passkey: register on /org/security, then sign in with it (virtual authenticator)", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const staff = await seedOnboardedStaff(suffix);

  const { cdp, authenticatorId } = await addVirtualAuthenticator(page);

  await staffSignInWithPassword(page, staff.email, staff.password);
  await expect(page).toHaveURL("/org");
  await page.goto("/org/security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("passkey-empty")).toBeVisible();
  // The screen passes no name, at the start or at the end. A name put on
  // either request on its way is not used: the registration goes through,
  // the row has no name, the list shows the unnamed fallback and the device
  // names the account by its email address.
  const staffSent = await watchRegistrationNames(page);
  await page.getByTestId("passkey-add").click();
  await expect(page.getByTestId("passkey-add-message")).toContainText("Passkey added");
  expect(staffSent).toEqual([undefined, undefined]);
  expect(await passkeyNames("staff", staff.email)).toEqual([null]);
  await expect(page.getByTestId("passkey-list").locator("li")).toHaveCount(1);
  await expect(page.getByTestId("passkey-list").locator("li")).toHaveText(/^matchwire passkey/);
  // Under the name, when it was registered (the value is the real clock's).
  await expect(page.locator('[data-testid^="passkey-registered-"]')).toHaveText(/^Registered /);
  expect(await savedAccountNames(cdp, authenticatorId)).toEqual([[staff.email, staff.email]]);

  // A second registration from the same authenticator: the authenticator
  // refuses (its credential is in the options' exclude list) and the face
  // says why, in the candidate tab's sentence. Nothing is stored.
  await page.getByTestId("passkey-add").click();
  await expect(page.getByTestId("passkey-add-message")).toHaveText(
    "A passkey from this device is already registered.",
  );
  await expect(page.getByTestId("passkey-list").locator("li")).toHaveCount(1);
  expect(await passkeyCount("staff", staff.email)).toBe(1);

  // Sign out, then sign back in with ONLY the passkey. The ceremony ends by
  // bouncing through /org/signin to the staff home (onboarding is complete) —
  // await THAT landing before moving on, or the goto aborts the in-flight
  // WebAuthn fetch.
  await page.request.post("/org/signout", { form: {} });
  await page.goto("/org/signin");
  await page.getByTestId("org-signin-passkey").click();
  await expect(page).toHaveURL("/org", { timeout: 15_000 });
  await page.goto("/org/security");
  await expect(page.getByTestId("security-2fa-status")).toBeVisible();

  // Passkey management: deletion is a two-step armed Confirm in the modal —
  // arm on the row verb, then confirm. On the narrow face the
  // strip opens under the name at the row's full width, so the name keeps
  // its line.
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 375, height: 812 });
  const passkeyRow = page.getByTestId("passkey-list").locator("li");
  const passkeyIdle = await rowGeometry(passkeyRow);
  await page.locator('[data-testid^="passkey-delete-"]').first().click();
  await expectStripBelowRowText(passkeyRow, passkeyIdle);
  if (desktop !== null) await page.setViewportSize(desktop);
  await page.locator('[data-testid^="passkey-delete-confirm-"]').click();
  await expect(page.getByTestId("security-passkey-deleted")).toBeVisible();
  await expect(page.getByTestId("passkey-empty")).toBeVisible();
});

test("passkey: one person registers the same authenticator in both realms — the refusal never crosses realms", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const email = `passkey-both-${randomUUID().slice(0, 8)}@example.com`;
  await signInBoth(page, email, "Passkey Both Realms");
  const { cdp, authenticatorId } = await addVirtualAuthenticator(page);

  // Candidate realm first. Which realm a modal wrote to is read from the
  // realms' own credential tables, not from the face.
  await page.goto("/profile?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("passkey-empty")).toBeVisible();
  // The candidate screen passes no name either, and a name put on the
  // requests on their way reaches neither the row nor the device: the
  // account the authenticator saved is named by the email address.
  const candidateSent = await watchRegistrationNames(page);
  await page.getByTestId("passkey-add").click();
  await expect(page.getByTestId("passkey-add-message")).toHaveText("Passkey added.");
  expect(candidateSent).toEqual([undefined, undefined]);
  expect(await passkeyNames("candidate", email)).toEqual([null]);
  expect(await savedAccountNames(cdp, authenticatorId)).toEqual([[email, email]]);
  await expect(page.getByTestId("passkey-list").locator("li")).toHaveText(/^matchwire passkey/);
  expect(await passkeyCount("staff", email)).toBe(0);
  // The candidate row's delete asks first: pressing it sends nothing, and
  // cancelling leaves the row and the stored passkey where they were.
  const candidateRow = page.getByTestId("passkey-list").locator("li");
  await expect(candidateRow.locator('[data-testid^="passkey-registered-"]')).toHaveText(
    /^Registered /,
  );
  await page.locator('[data-testid^="passkey-delete-"]').first().click();
  const question = candidateRow.getByRole("alertdialog", { name: "Delete this passkey?" });
  await expect(question).toBeVisible();
  await expect(candidateRow).toHaveCount(1);
  expect(await passkeyCount("candidate", email)).toBe(1);
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
  await expect(candidateRow).toHaveCount(1);
  expect(await passkeyCount("candidate", email)).toBe(1);

  // Same person, same authenticator, staff realm: the staff options exclude
  // only staff credentials, so the registration goes through.
  await page.goto("/org?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("passkey-empty")).toBeVisible();
  const staffSent = await watchRegistrationNames(page);
  await page.getByTestId("passkey-add").click();
  await expect(page.getByTestId("passkey-add-message")).toHaveText("Passkey added.");
  expect(staffSent).toEqual([undefined, undefined]);
  await expect(page.getByTestId("passkey-list").locator("li")).toHaveCount(1);
  expect(await passkeyCount("candidate", email)).toBe(1);
  expect(await passkeyNames("staff", email)).toEqual([null]);
  // Both sessions are live here: neither realm renames a passkey.
  await expectPasskeyRenameClosed(page, "candidate", email);
  await expectPasskeyRenameClosed(page, "staff", email);
  expect(await savedAccountNames(cdp, authenticatorId)).toEqual([
    [email, email],
    [email, email],
  ]);

  // Back in the candidate realm, confirming removes that realm's passkey and
  // leaves the staff one alone.
  await page.goto("/profile?settings=security");
  await expect(page.getByTestId("passkey-list").locator("li")).toHaveCount(1);
  await page.locator('[data-testid^="passkey-delete-"]').first().click();
  await page.locator('[data-testid^="passkey-delete-confirm-"]').click();
  await expect(page.getByTestId("security-passkey-deleted")).toBeVisible();
  await expect(page.getByTestId("passkey-empty")).toBeVisible();
  expect(await passkeyCount("candidate", email)).toBe(0);
  expect(await passkeyCount("staff", email)).toBe(1);
});

test("passkey sign-in the authenticator refuses keeps the focus on the pressed hand, on both entrances", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // An authenticator holding no passkey for this site: the ceremony is
  // refused on the device and nothing is posted.
  await addVirtualAuthenticator(page);
  for (const [path, testId] of [
    ["/org/signin", "org-signin-passkey"],
    ["/signin", "signin-passkey"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
    const hand = page.getByTestId(testId);
    await hand.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId(`${testId}-error`)).toBeVisible({ timeout: 15_000 });
    await expect(hand).toBeEnabled();
    await expect(hand).toBeFocused();
  }
});

test("staff settings modal journey: menu door → six-tab walk → Esc, and the 375px fullscreen face", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const staff = await seedOnboardedStaff(suffix);
  await staffSignInWithPassword(page, staff.email, staff.password);
  await expect(page).toHaveURL("/org");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

  await page.getByTestId("shell-context-trigger").click();
  await expect(page.getByTestId("shell-settings")).toBeVisible();
  await expect(page.getByTestId("shell-org-settings")).toHaveCount(0);
  await page.getByTestId("shell-settings").click();

  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page).toHaveURL("/org?settings=account");
  await expect(page.getByTestId("account-email")).toHaveText(staff.email);
  // The time zone's one home is this tab.
  await expect(page.getByTestId("account-time-zone-select")).toBeVisible();

  await expect(page.getByTestId("settings-tab-divider")).toHaveCount(0);
  await page.getByTestId("settings-tab-notifications").click();
  await expect(page.getByTestId("notifications-table")).toBeVisible();
  await expect(page.getByTestId("notification-row-mutual_interest")).toBeVisible();
  await expect(page.getByTestId("notification-row-new_candidate")).toHaveCount(0);
  await expect(page.getByTestId("email-not-configured")).toBeVisible();
  await expect(page.getByTestId("push-section")).toHaveCount(0);
  await page.getByTestId("settings-tab-connections").click();
  await expect(page.getByTestId("settings-skeleton-connections")).toHaveCount(0);
  await expect(page.getByTestId("connections-calendar-unavailable")).toBeVisible();
  await expect(page.getByTestId("connections-calendar-group")).toHaveCount(0);
  await expect(page.getByTestId("sources-group")).toHaveCount(0);
  await page.getByTestId("settings-tab-ai").click();
  await expect(page.getByTestId("ai-connect-guide")).toBeVisible();
  await expect(page.getByTestId("mcp-url-pending")).toBeVisible();
  const aiPanel = page.getByTestId("settings-tab-panel-ai");
  await expect(aiPanel.getByTestId("ai-oauth-connections")).toHaveCount(0);
  await expect(aiPanel.getByTestId("ai-connections-list")).toHaveCount(0);
  await expect(page.getByTestId("settings-tab-developer")).toHaveCount(0);
  // The data tab: self-removal only — the honest enumeration is always
  // visible and no export rows exist (a staff member has no export corpus).
  await page.getByTestId("settings-tab-data").click();
  await expect(page.getByTestId("delete-consequences")).toBeVisible();
  await expect(page.getByTestId("privacy-export-link")).toHaveCount(0);
  await page.getByTestId("settings-tab-security").click();
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Not set up");
  await expect(page.getByTestId("security-password-current")).toBeVisible();

  // Esc closes one layer: the modal leaves, the underlay page and its URL
  // stay (settings alone stripped), focus returns to the menu pill.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-modal")).toBeHidden();
  await expect(page).toHaveURL("/org");
  await expect(page.getByTestId("shell-context-trigger")).toBeFocused();

  // The 375px face: the modal opens fullscreen with the top tab strip.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/org?settings=security");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("settings-tablist")).toHaveAttribute(
    "aria-orientation",
    "horizontal",
  );
  await page.getByTestId("settings-tab-account").click();
  await expect(page.getByTestId("account-email")).toBeVisible();
  await page.getByTestId("settings-tab-notifications").click();
  await expect(page.getByTestId("notifications-table")).toBeVisible();
  await page.getByTestId("settings-tab-data").click();
  await expect(page.getByTestId("delete-consequences")).toBeVisible();
  await page.getByTestId("settings-tab-security").click();
  await expect(page.getByTestId("security-password-current")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-modal")).toBeHidden();
  await expect(page).toHaveURL("/org");
});

test("staff 2FA backup code sign-in toggles modes, consumes once, rejects bogus or reused codes generically, and the security tab counts and re-issues the codes", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const suffix = randomUUID().slice(0, 8);
  const staff = await seedOnboardedStaff(suffix);

  // Register TOTP and keep the one-time backup codes — issued at
  // ACTIVATION — by splitting newlines, trimming, and requiring at least
  // one non-empty code.
  await staffSignInWithPassword(page, staff.email, staff.password);
  await expect(page).toHaveURL("/org");
  await page.goto("/org/security");
  // Signed in a moment ago and not yet registered: no password field, and
  // the start pressed from the keyboard lands on its section (D-403).
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("security-2fa-start")).toBeVisible();
  await expect(page.getByTestId("security-2fa-password")).toHaveCount(0);
  await page.getByTestId("security-2fa-start").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("security-totp-qr")).toBeVisible();
  await expect(page.getByTestId("security-section-2fa")).toBeFocused();
  await page.getByTestId("security-totp-manual-toggle").click();
  const secret = (await page.getByTestId("security-totp-secret").innerText()).replaceAll(" ", "");
  await page.getByTestId("security-2fa-code").fill(generateSync({ secret }));
  await page.getByTestId("security-2fa-activate").click();
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Enabled");
  await expect(page.getByTestId("security-backup-codes")).toBeVisible();
  const backupCodes = ((await page.getByTestId("security-backup-codes").textContent()) ?? "")
    .split("\n")
    .map((code) => code.trim())
    .filter((code) => code.length > 0);
  expect(backupCodes.length).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId("security-2fa-backup-remaining")).toHaveText(
    // copy-free: the plural message includes the current backup code count.
    "10 backup codes are left.",
  );
  await page.request.post("/org/signout", { form: {} });

  // The 2FA step's toggle swaps to the backup-code input and back.
  await staffSignInWithPassword(page, staff.email, staff.password);
  await expect(page.getByTestId("org-signin-totp-code")).toBeVisible();
  await page.getByTestId("org-signin-use-backup-code").click();
  await expect(page.getByTestId("org-signin-backup-code")).toBeVisible();
  await expect(page.getByTestId("org-signin-totp-code")).not.toBeVisible();
  await page.getByTestId("org-signin-use-totp").click();
  await expect(page.getByTestId("org-signin-totp-code")).toBeVisible();
  await expect(page.getByTestId("org-signin-backup-code")).not.toBeVisible();
  await page.getByTestId("org-signin-use-backup-code").click();

  // A bogus code refuses with the single generic catalog string
  // (auth:errors.backupCodeInvalid) and mints no session.
  const sessionsBefore = await staffSessionCount(staff.email);
  await page.getByTestId("org-signin-backup-code").fill("not-a-backup-code");
  await page.getByTestId("org-signin-backup-submit").click();
  await expect(page.getByTestId("org-signin-error")).toHaveText(
    "This backup code cannot be used. Try another unused code.",
  );
  expect(await staffSessionCount(staff.email)).toBe(sessionsBefore);

  // The real code signs in — +1 session, home landing (onboarding was
  // completed earlier) — and better-auth consumes it.
  const consumed = backupCodes[0] as string;
  await page.getByTestId("org-signin-backup-code").fill(consumed);
  await page.getByTestId("org-signin-backup-submit").click();
  await expect(page).toHaveURL("/org"); // Let sign-in settle before continuing.
  expect(await staffSessionCount(staff.email)).toBe(sessionsBefore + 1);

  // Reuse refusal on a fresh challenge: the consumed code is dead, the
  // message is the SAME generic string (no consumed-vs-invalid oracle), and
  // no session appears.
  await page.request.post("/org/signout", { form: {} });
  await staffSignInWithPassword(page, staff.email, staff.password);
  await expect(page.getByTestId("org-signin-totp-code")).toBeVisible();
  await page.getByTestId("org-signin-use-backup-code").click();
  const sessionsBeforeReuse = await staffSessionCount(staff.email);
  await page.getByTestId("org-signin-backup-code").fill(consumed);
  await page.getByTestId("org-signin-backup-submit").click();
  await expect(page.getByTestId("org-signin-error")).toHaveText(
    "This backup code cannot be used. Try another unused code.",
  );
  await expect(page).toHaveURL(/\/org\/signin$/);
  expect(await staffSessionCount(staff.email)).toBe(sessionsBeforeReuse);

  await page.getByTestId("org-signin-use-totp").click();
  await page.getByTestId("org-signin-totp-code").fill(generateSync({ secret }));
  await page.getByTestId("org-signin-totp-submit").click();
  await expect(page).toHaveURL("/org");
  await page.goto("/org?settings=security");
  await expect(page.getByTestId("security-2fa-status")).toHaveText("Enabled");
  await expect(page.getByTestId("security-2fa-backup-remaining")).toHaveText(
    // copy-free: the plural message includes the current backup code count.
    "9 backup codes are left.",
  );
  await page.getByTestId("security-2fa-reissue").click();
  await page.getByTestId("security-2fa-reissue-password").fill(staff.password);
  await page.getByTestId("security-2fa-reissue-submit").click();
  await expect(page.getByTestId("security-2fa-reissued")).toBeVisible();
  await expect(page.getByTestId("security-backup-codes")).toBeVisible();
  const reissuedCodes = ((await page.getByTestId("security-backup-codes").textContent()) ?? "")
    .split("\n")
    .map((code) => code.trim())
    .filter((code) => code.length > 0);
  expect(reissuedCodes).toHaveLength(10);
  for (const code of reissuedCodes) expect(backupCodes).not.toContain(code);
  await expect(page.getByTestId("security-2fa-backup-remaining")).toHaveText(
    // copy-free: the plural message includes the current backup code count.
    "10 backup codes are left.",
  );
  // The completion face owns the section: no disable / re-issue hand under
  // "save these codes".
  await expect(page.getByTestId("security-2fa-reissue")).toBeHidden();
  await expect(page.getByTestId("security-2fa-disable")).toBeHidden();

  // An OLD, never-used code is dead at once; a NEW one signs in.
  await page.request.post("/org/signout", { form: {} });
  await staffSignInWithPassword(page, staff.email, staff.password);
  await page.getByTestId("org-signin-use-backup-code").click();
  await page.getByTestId("org-signin-backup-code").fill(backupCodes[1] as string);
  await page.getByTestId("org-signin-backup-submit").click();
  await expect(page.getByTestId("org-signin-error")).toHaveText(
    "This backup code cannot be used. Try another unused code.",
  );
  await page.getByTestId("org-signin-backup-code").fill(reissuedCodes[0] as string);
  await page.getByTestId("org-signin-backup-submit").click();
  await expect(page).toHaveURL("/org");
  await page.goto("/org?settings=security");
  await expect(page.getByTestId("security-2fa-backup-remaining")).toHaveText(
    // copy-free: the plural message includes the current backup code count.
    "9 backup codes are left.",
  );
});
