import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { E2E_NOPIN_DATABASE_URL, withDbAt } from "../helpers/db";
import { E2E_PASSWORD, E2E_STAFF_PASSWORD, seedStaffAccount } from "../helpers/session";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

// Omit BETTER_AUTH_URL so both realms must derive the trusted origin from the request.

test.describe.configure({ mode: "serial" });

const candidateEmail = `nopin-candidate-${randomUUID().slice(0, 8)}@example.com`;
const staffEmail = `nopin-staff-${randomUUID().slice(0, 8)}@example.com`;

test("seed the organization explicitly (the pinless lane's own database)", async () => {
  await withDbAt(E2E_NOPIN_DATABASE_URL, async (client) => {
    const { rowCount } = await client.query("SELECT 1 FROM organizations LIMIT 1");
    if (rowCount === 0) {
      // Explicit opt-out: this lane's staff sign-ins are
      // password-only with no TOTP — keep staff-2FA enforcement off.
      await client.query(
        "INSERT INTO organizations (name, require_staff_two_factor) VALUES ('matchwire e2e nopin', false)",
      );
    }
  });
});

test("candidate form sign-up then sign-in reaches /profile without a pin (AC3)", async ({
  page,
}) => {
  await page.goto("/signin?mode=signup");
  await page.getByTestId("signup-email").fill(candidateEmail);
  await page.getByTestId("signup-password").fill(E2E_PASSWORD);
  await page.getByTestId("signup-submit").click();
  await expect(page).toHaveURL(/\/profile$/);

  // Drop the session and walk the SIGN-IN form too — both action verbs
  // forward the request into better-auth's origin check.
  await page.request.post("/signout", { form: {} });
  await page.goto("/signin");
  await page.getByTestId("signin-email").fill(candidateEmail);
  await page.getByTestId("signin-password").fill(E2E_PASSWORD);
  await page.getByTestId("signin-submit").click();
  await expect(page).toHaveURL(/\/profile$/);
});

test("staff form sign-in reaches the staff home without a pin (AC4)", async ({ page }) => {
  await withDbAt(E2E_NOPIN_DATABASE_URL, (client) =>
    // Without a membership the onboarding gate cannot intercept the sign-in.
    seedStaffAccount(client, staffEmail, "Nopin Staff", { roster: false }),
  );
  await page.goto("/org/signin");
  await page.getByTestId("org-signin-email").fill(staffEmail);
  await page.getByTestId("org-signin-continue").click();
  await page.getByTestId("org-signin-password").fill(E2E_STAFF_PASSWORD);
  await page.getByTestId("org-signin-submit").click();
  await expect(page).toHaveURL(/\/org$/);
});

test("a cross-site Origin on the sign-in action POST stays rejected (AC5)", async ({ page }) => {
  // Request-derived trust must NOT accept a foreign Origin. Two stacked
  // CSRF layers reject it: React Router's own action guard
  // (throwIfPotentialCSRFAttack — 400, fires first on document POSTs) and
  // better-auth's origin check beneath it (403). Accept exactly those two
  // refusal shapes on the action face so the assertion survives framework
  // layering, and pin better-auth's own 403 on the mounted API face below —
  // that is the layer requestOriginTrust feeds.
  const candidate = await page.request.post("/signin", {
    form: { intent: "signin", email: candidateEmail, password: E2E_PASSWORD },
    headers: { origin: "https://evil.example" },
  });
  expect([400, 403]).toContain(candidate.status());

  const staff = await page.request.post("/org/signin", {
    form: { intent: "password", email: staffEmail, password: E2E_STAFF_PASSWORD },
    headers: { origin: "https://evil.example" },
  });
  expect([400, 403]).toContain(staff.status());

  // better-auth's 403 itself, on the handler path that evaluates the SAME
  // trustedOrigins function — proves request-host trust never became a
  // wildcard for foreign Origins.
  const candidateApi = await page.request.post("/api/auth/sign-in/email", {
    data: { email: candidateEmail, password: E2E_PASSWORD },
    headers: { origin: "https://evil.example" },
  });
  expect(candidateApi.status()).toBe(403);

  const staffApi = await page.request.post("/api/org-auth/sign-in/email", {
    data: { email: staffEmail, password: E2E_STAFF_PASSWORD },
    headers: { origin: "https://evil.example" },
  });
  expect(staffApi.status()).toBe(403);
});
