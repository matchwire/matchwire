import { randomUUID } from "node:crypto";
import { expect, request as playwrightRequest, test } from "@playwright/test";
import { generateSync } from "otplib";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import {
  ageVerification,
  E2E_STAFF_PASSWORD,
  personByEmail,
  signIn,
  signInBoth,
  signInStaff,
  staffSignInWalk,
} from "../helpers/session";

/**
 * Exercise representative realm-gated URLs in isolated browser contexts. Candidate sessions must never open
 * employer surfaces, staff sessions must never open candidate surfaces, and 2FA enforcement must hold staff
 * without TOTP registration at the security page.
 */

const EMPLOYER_REPRESENTATIVES = [
  "/pools",
  "/jobs",
  "/messages",
  "/report",
  "/org",
  "/org/profile",
  "/org/decisions",
  "/jobs/00000000-0000-4000-8000-000000000000/interest",
];
const CANDIDATE_REPRESENTATIVES = [
  "/profile",
  // `/applications` redirects to `/`, so use a detail URL; the realm gate runs before resource lookup.
  "/applications/00000000-0000-4000-8000-000000000000",
  // The retired index URL is unregistered (404), so use a room URL; the realm gate runs before resource lookup.
  "/conversations/00000000-0000-4000-8000-000000000000",
  "/conditions",
  // A 301 stub inside the candidate shell (the employer side's
  // `/jobs/<id>/interest` twin): the shell gate runs before the redirect, so
  // the refused destination is the legacy path itself.
  "/intent",
];

test("signed out: both faces bounce to their own sign-in", async ({ page }) => {
  // Each gate carries the refused destination as returnTo so sign-in can restore it.
  for (const path of CANDIDATE_REPRESENTATIVES) {
    await page.goto(path);
    await expect(page, `${path} must land on /signin`).toHaveURL(
      `/signin?returnTo=${encodeURIComponent(path)}`,
    );
  }
  for (const path of EMPLOYER_REPRESENTATIVES) {
    await page.goto(path);
    await expect(page, `${path} must land on /org/signin`).toHaveURL(
      `/org/signin?returnTo=${encodeURIComponent(path)}`,
    );
  }
});

test("a candidate session opens no employer surface — the staff sign-in is always demanded", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signIn(page, `realm-cand-${suffix}@example.com`, "Realm Candidate");
  await page.goto("/profile");
  await expect(page).toHaveURL(/\/profile$/); // own face opens
  for (const path of EMPLOYER_REPRESENTATIVES) {
    await page.goto(path);
    await expect(page, `${path} must demand the STAFF sign-in`).toHaveURL(
      `/org/signin?returnTo=${encodeURIComponent(path)}`,
    );
  }
});

test("a staff session opens no candidate surface — the candidate sign-in is always demanded", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signInStaff(page, `realm-staff-${suffix}@example.com`, "Realm Staff");
  await page.goto("/jobs");
  await expect(page).toHaveURL(/\/jobs$/); // own face opens
  for (const path of CANDIDATE_REPRESENTATIVES) {
    await page.goto(path);
    await expect(page, `${path} must demand the CANDIDATE sign-in`).toHaveURL(
      `/signin?returnTo=${encodeURIComponent(path)}`,
    );
  }
});

test("a staff-only session opening /decisions… lands on /org/decisions… with its query", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signInStaff(page, `realm-staff-decisions-${suffix}@example.com`, "Realm Staff Decisions");
  const landed = () => {
    const url = new URL(page.url());
    return `${url.pathname}${url.search}`;
  };

  await page.goto("/decisions?tab=log");
  await expect(page.getByTestId("decisions-tab-log")).toHaveAttribute("aria-selected", "true");
  expect(landed()).toBe("/org/decisions?tab=log");
  await expect(page.locator('nav a[href="/org"]').first()).toBeVisible();

  const ref = "00000000-0000-4000-8000-000000000000";
  await page.goto(`/decisions/advance/${ref}`);
  await expect(page.getByTestId("decision-not-found")).toBeVisible();
  expect(landed()).toBe(`/org/decisions/advance/${ref}`);

  // The data-request shape a client-side navigation sends: the target is the document URL.
  const wire = await page.request.get("/decisions.data?tab=log&_routes=routes%2Fdecisions", {
    maxRedirects: 0,
  });
  const body = await wire.text();
  expect(body).toContain("/org/decisions?tab=log");
  expect(body).not.toMatch(/\.data|_routes/);
});

test("2FA-enforcing organization: TOTP-less staff are held at /org/onboarding; an admin can waive from behind the gate", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `realm-2fa-admin-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Realm 2FA Admin");
  const admin = await personByEmail(adminEmail);
  await withDb((client) =>
    client.query(
      // signInBoth already seated this staff as a `member` — upgrade.
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'admin', now())
       ON CONFLICT (organization_id, person_id) DO UPDATE SET role = EXCLUDED.role`,
      [admin.organizationId, admin.id],
    ),
  );
  // The 2FA policy lives on the authentication tab as one switch that saves
  // the moment it is pressed (no save button).
  await page.goto("/org/auth");
  // The switch is a value-less button: a pre-hydration press does nothing.
  await expectHydrated(page);
  const twoFactorSwitch = page.getByTestId("org-2fa-policy-switch");
  await expect(twoFactorSwitch).toHaveAttribute("aria-checked", "false");
  // Before the press, the switch says what it does to the person pressing it
  // (D-258): the consequence for every staff member, and — this admin has no
  // TOTP — that their own next step is the onboarding page.
  await expect(page.getByTestId("org-2fa-policy-note")).toHaveText(
    "Once required, every staff member, including you, is asked to register two-factor authentication the next time they open a page.",
  );
  await expect(page.getByTestId("org-2fa-policy-unregistered-note")).toHaveText(
    "You have not registered two-factor authentication yet, so requiring it moves you to account setup right away. You return here once registered.",
  );
  await twoFactorSwitch.click();
  await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Forg%2Fauth$/);
  await expect(page.getByRole("heading", { level: 1, name: "Account setup" })).toBeFocused();

  try {
    await page.goto("/");
    await expect(page).toHaveURL("/");
    await expect(page.getByTestId("home-candidate")).toBeVisible();
    await expect(page.getByTestId("home-staff")).toHaveCount(0);
    // With the staff session ALONE, `/` only forwards to `/org`, whose loader
    // holds the gate: the same held session, minus the candidate cookies.
    const staffCookies = (await page.context().cookies())
      .filter((cookie) => cookie.name.includes("mw-staff"))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    expect(staffCookies).not.toBe("");
    const staffOnly = await playwrightRequest.newContext({
      baseURL: new URL(page.url()).origin,
      extraHTTPHeaders: { cookie: staffCookies },
    });
    try {
      const forward = await staffOnly.get("/", { maxRedirects: 0 });
      expect(forward.status()).toBe(302);
      expect(forward.headers().location).toBe("/org");
      const gate = await staffOnly.get("/org", { maxRedirects: 0 });
      expect(gate.status()).toBe(302);
      expect(gate.headers().location).toBe("/org/onboarding?returnTo=%2Forg");
    } finally {
      await staffOnly.dispose();
    }
    await page.goto("/org");
    await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Forg$/);

    await page.goto("/jobs");
    await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Fjobs$/);
    await expect(page.getByTestId("onboarding-2fa-lead")).toBeVisible();

    // The admin escape hatch: waiving the requirement from BEHIND the gate
    // (the /org/auth toggle itself is gate-locked). It changes the policy
    // for the whole organization, so it is confirmed in place first — the
    // trigger is a plain button until the page hydrates.
    await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
    // Confirming lifts the policy, says so once, and resumes the
    // interrupted destination; the confirm face itself (its question, the
    // focus on Back, backing out unsent) is the onboarding route's
    // interaction test.
    await page.getByTestId("onboarding-2fa-waive").click();
    await page.getByTestId("onboarding-2fa-waive-confirm").click();
    await expect(page).toHaveURL(/\/jobs$/);
    await expect(
      page.getByTestId("toast").filter({ hasText: "The two-factor requirement has been waived." }),
    ).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1, name: "Jobs" })).toBeFocused();
    await page.goto("/org/auth");
    await expect(page).toHaveURL(/\/org\/auth$/);
    await expectHydrated(page);
    await expect(page.getByTestId("org-2fa-policy-switch")).toHaveAttribute(
      "aria-checked",
      "false",
    );

    // Re-arm the gate to walk the SECOND escape: the quiet
    // signout — the shell context menu is unreachable from here.
    await page.getByTestId("org-2fa-policy-switch").click();
    await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Forg%2Fauth$/);
    await page.getByTestId("onboarding-signout").click();
    await expect(page).toHaveURL(/\/org\/signin$/);

    await staffSignInWalk(page, adminEmail, /\/org\/onboarding\?returnTo=%2Forg$/);
    await page.goto("/org/auth");
    await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Forg%2Fauth$/);
    await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
    // Signed in a moment ago: the start draws no password field. The face
    // stays open past the fifteen minutes (the session aged in the database),
    // so the press is refused under a field that appears, with the focus on
    // it, and nothing is registered (docs/decisions/0273).
    await expect(page.getByTestId("onboarding-2fa-password")).toHaveCount(0);
    await ageVerification("staff", adminEmail);
    await page.getByTestId("onboarding-2fa-start").click();
    const recheck = page.getByTestId("onboarding-2fa-password-error");
    await expect(recheck).toHaveText(
      "Some time has passed. Enter your current password to continue.",
    );
    await expect(page.getByTestId("onboarding-2fa-password")).toBeFocused();
    await expect(page.getByTestId("onboarding-totp-qr")).toHaveCount(0);
    await page.getByTestId("onboarding-2fa-password").fill(E2E_STAFF_PASSWORD);
    await page.getByTestId("onboarding-2fa-start").click();
    const secret = (await page.getByTestId("onboarding-totp-secret").innerText()).replaceAll(
      " ",
      "",
    );
    await page.getByTestId("onboarding-2fa-code").fill(generateSync({ secret }));
    await page.getByTestId("onboarding-2fa-activate").click();
    await expect(page).toHaveURL(/\/org\/auth$/);
    await expect(page.getByTestId("org-tab-heading")).toHaveText("Authentication");
    await expect(page.getByTestId("org-tab-heading")).toBeFocused();
    // Registered now: the consequence sentence stays, the viewer's own note goes.
    await expect(page.getByTestId("org-2fa-policy-note")).toBeVisible();
    await expect(page.getByTestId("org-2fa-policy-unregistered-note")).toHaveCount(0);
  } finally {
    // Organization-global flag: clear it directly so later suites are
    // unaffected even when an assertion above fails mid-walk.
    await withDb((client) =>
      client.query("UPDATE organizations SET require_staff_two_factor = false"),
    );
  }
});
