import { expect, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { isolateRateLimitBucket } from "../helpers/rate-limit";
import { E2E_PASSWORD } from "../helpers/session";

// Run before other projects so the first candidate signs up before any employer exists.

test.describe.configure({ mode: "serial" });

test("sign-up succeeds with zero organizations and creates none (ADR-0120)", async ({ page }) => {
  // The sign-up is sent from an address of its own (helpers/rate-limit.ts).
  await isolateRateLimitBucket(page);
  await page.goto("/signin?mode=signup");
  await page.getByTestId("signup-email").fill("no-org@example.com");
  await page.getByTestId("signup-password").fill(E2E_PASSWORD);
  await page.getByTestId("signup-submit").click();

  // The session establishes on `{ personId, email }` alone, so onboarding's
  // first step is reachable with no employer in the market at all
  // (`isOnboardingAllowedPath`).
  await expect(page).toHaveURL(/\/profile$/);

  // The person and its auth user exist; `organizations` is untouched — the
  // invariant ADR-0120 actually states.
  const counts = await withDb(async (client) => ({
    organizations: Number(
      (await client.query("SELECT count(*) FROM organizations")).rows[0]?.count,
    ),
    persons: Number((await client.query("SELECT count(*) FROM persons")).rows[0]?.count),
    authUsers: Number(
      (await client.query("SELECT count(*) FROM candidate_auth_users")).rows[0]?.count,
    ),
  }));
  expect(counts).toEqual({ organizations: 0, persons: 1, authUsers: 1 });

  // The `no-org@example.com` person outlives this test on purpose: persons
  // are service-global and carry no organization, so the row is correct at
  // any organization count. Only this file counts globally (deletion.spec.ts
  // scopes its counts by id) — a future global count must seed its own world.
  await page.request.post("/signout", { form: {} });
});

test("the e2e setup seeds the organization explicitly (never the product path)", async () => {
  // Explicit opt-out: the e2e staff sessions are password-only
  // with no TOTP registered — keep the organization's staff-2FA enforcement off
  // (realm-gates.spec.ts opts back in to prove the gate).
  await withDb((client) =>
    client.query(
      "INSERT INTO organizations (name, require_staff_two_factor) VALUES ('matchwire e2e', false)",
    ),
  );
});
