import { expect, test } from "@playwright/test";
import { E2E_ORG_SIGNUP_DATABASE_URL, withDbAt } from "../helpers/db";
import {
  collectHydrationComplaints,
  countRestRequests,
  LOCALES,
  pinLocale,
  rawKeys,
} from "../helpers/entrance-catalog";
import {
  ensureOrganization as ensureOrganizationAt,
  seedMagicToken as seedMagicTokenAt,
  seedWelcomeClaim as seedWelcomeClaimAt,
  verifyUrlWithClaim,
} from "../helpers/magic-link";
import { isolateRateLimitBucket } from "../helpers/rate-limit";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * The magic-link tests use the org-signup lane (ADR-0161). Its server
 * has a mailer configured so the sign-in page offers the link.
 * The verify endpoint sends no mail, and the send leg is
 * integration-covered (apps/web) — e2e has no mail capture, so the
 * verification row is seeded directly and the verify URL hand-built with
 * exactly the parameters the /signin action wires (the established
 * org-signup convention). Walks: the mode-neutral entry on both arms, the
 * first-time verify landing on /welcome and continuing to /profile, the
 * registered re-verify skipping /welcome, and the consumed link falling back
 * to /signin's readable error.
 */

test.describe.configure({ mode: "serial" });

// Each scenario verifies from its own rate-limit bucket (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

// The seeded legs live in helpers/magic-link.ts; this lane binds its database.
const ensureOrganization = () => ensureOrganizationAt(E2E_ORG_SIGNUP_DATABASE_URL);
const seedMagicToken = (email: string) => seedMagicTokenAt(E2E_ORG_SIGNUP_DATABASE_URL, email);
const seedWelcomeClaim = () => seedWelcomeClaimAt(E2E_ORG_SIGNUP_DATABASE_URL);

test("Both modes offer the same email link and explain account creation for new users", async ({
  page,
}) => {
  // Login arm: the quiet trigger carries the mode-neutral title.
  await page.goto("/signin");
  await expect(page.getByTestId("magic-link-toggle")).toBeVisible();
  await expect(page.getByTestId("magic-link-toggle")).toHaveText("Continue with an email link");

  // Register arm: the SAME entry, and its note says honestly that a
  // first-time address gets a new account. The pre-send note carries the
  // validity window; the password-free aside appears only after sending.
  await page.goto("/signin?intent=register");
  await expect(page.getByTestId("magic-link-toggle")).toHaveText("Continue with an email link");
  await page.getByTestId("magic-link-toggle").click();
  await expect(page.getByTestId("magic-link-email")).toBeVisible();
  await expect(
    page.getByText(
      "We'll send a link valid for 5 minutes to the email address you enter. If you're new, it will create your account.",
    ),
  ).toBeVisible();
});

test("A new address reaches /welcome then /profile and reusing the link shows an error at /signin", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await ensureOrganization();
  const email = `magic-first-${Date.now()}@example.test`;
  const token = await seedMagicToken(email);
  const claim = await seedWelcomeClaim();
  const consumedUrl = verifyUrlWithClaim(token, claim);

  // Opening the mailed link: the first-time address is created and lands on
  // the explicit new-account surface, already signed in.
  await page.goto(consumedUrl);
  await expect(page).toHaveURL(/\/welcome\?claim=/);
  await expect(page.getByTestId("welcome-created")).toContainText(email);
  // /welcome is a sign-up entrance (ADR-0099): it carries the entrance tier and speaks it whole.
  await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
  expect(await rawKeys(page)).toEqual([]);
  await expect(page.getByTestId("welcome-signout")).toBeVisible();
  await expect(page.getByTestId("welcome-delete")).toBeVisible();

  // The one solid action continues into the product.
  await page.getByTestId("welcome-continue").click();
  await expect(page).toHaveURL(/\/profile$/);
  // Leaving the entrance: the page outside speaks with the rest of the catalog.
  await expect(page.getByTestId("shell-header")).toBeVisible();
  expect(await rawKeys(page)).toEqual([]);

  // The consumed link re-opened SIGNED OUT (the common shape: another
  // device, or long after): back on the entrance with the readable
  // magic-link error — never a raw code page. Signed-in re-opens would
  // bounce off /signin's session gate instead, so shed the session first.
  await page.context().clearCookies();
  await page.goto(consumedUrl);
  await expect(page).toHaveURL(/\/signin\?error=INVALID_TOKEN$/);
  await expect(page.getByTestId("signin-error")).toContainText(
    "This link is no longer valid. It may have expired or already been used. Links are valid for 5 minutes and work once.",
  );

  // The registered address's next verify skips /welcome and lands straight
  // on the callback destination.
  const secondToken = await seedMagicToken(email);
  await page.goto(verifyUrlWithClaim(secondToken, null));
  await expect(page).toHaveURL(/\/profile$/);
});

for (const locale of LOCALES) {
  test(`${locale}: /welcome hydrates with the entrance resources and fallback chain and continues without raw keys`, async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await ensureOrganization();
    // The locale cookie overrides browser negotiation to exercise each welcome translation.
    await pinLocale(context, baseURL as string, locale);
    const complaints = collectHydrationComplaints(page);
    const rest = countRestRequests(page);
    const email = `magic-entrance-${locale.toLowerCase()}-${Date.now()}@example.test`;
    const token = await seedMagicToken(email);
    const claim = await seedWelcomeClaim();

    await page.goto(verifyUrlWithClaim(token, claim));
    await expect(page).toHaveURL(/\/welcome\?claim=/);
    await expect(page.getByTestId("welcome-created")).toContainText(email);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
    await expect(page.locator("html")).toHaveAttribute(
      "data-i18n-resources",
      locale === "en" ? "en" : `${locale},en`,
    );
    await page.waitForLoadState("networkidle");
    expect(await rawKeys(page)).toEqual([]);
    expect(rest.count()).toBe(0);

    await page.getByTestId("welcome-continue").click();
    await expect(page).toHaveURL(/\/profile$/);
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    expect(await rawKeys(page)).toEqual([]);
    expect(complaints).toEqual([]);
  });
}

test("Reloading /welcome after first verification keeps returnTo through setup", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await ensureOrganization();
  const email = `magic-return-${Date.now()}@example.test`;
  const token = await seedMagicToken(email);
  const claim = await seedWelcomeClaim();

  // The mailed link was minted from a deep-linked entrance: the welcome
  // surface carries the deep link and its continue button restores it. The
  // destination carries its own query on purpose: this is the shape a real
  // server refused as an invalid callback until the verify request was
  // compensated at the route, and both the dev and the prod lane
  // walk it here.
  await page.goto(verifyUrlWithClaim(token, claim, "/decisions?tab=log"));
  // better-auth composes the landing itself, so the returnTo's encoding is
  // its choice — compare the parsed parameter, not the byte shape.
  await expect(page).toHaveURL(/\/welcome\?claim=/);
  expect(new URL(page.url()).searchParams.get("returnTo")).toBe("/decisions?tab=log");
  await expect(page.getByTestId("welcome-created")).toContainText(email);
  await expect(page.getByTestId("welcome-continue")).toHaveAttribute("href", "/decisions?tab=log");

  // A reload of the SAME URL: the claim is consumed, so the surface no
  // longer re-asserts the creation — and the person lands where they were
  // going, not on a bare /profile fallback. The destination is a
  // gated face and this person has not walked onboarding, so the gate's own
  // URL says the deep link was carried: /profile holds it as returnTo.
  await page.reload();
  await expect(page).toHaveURL(/\/profile\?returnTo=%2Fdecisions%3Ftab%3Dlog$/);
  await expect(page.getByTestId("welcome-created")).toHaveCount(0);

  // Signed out, the same welcome URL sends the person to the entrance WITH
  // the deep link, so a re-sign-in resumes it.
  await page.context().clearCookies();
  await page.goto(`/welcome?claim=${encodeURIComponent(claim)}&returnTo=%2Fdecisions%3Ftab%3Dlog`);
  await expect(page).toHaveURL(/\/signin\?returnTo=%2Fdecisions%3Ftab%3Dlog$/);
});

/**
 * A public, externally listed job (the D-079 face) on this lane: externally
 * ready posting, one version row, an indexable permission in date, the
 * implicit open seat. Keep the saved name distinct from the owner's current name.
 */
async function seedPublicJob(): Promise<{ jobId: string; organizationName: string }> {
  const posting = {
    schemaVersion: JOB_POSTING_VERSION,
    title: "Larch Software Engineer",
    description: "Opening for the job continuation test.",
    hiringOrganization: { name: "Larch Hiring Inc.", address: "1-1-1 Roppongi, Minato, Tokyo" },
    contact: { email: "careers@larch.example" },
    employmentType: "FULL_TIME",
    jobLocations: ["JP-13"],
    remote: "hybrid",
    baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
    laborConditions: { placeOfWork: "1-1-1 Roppongi, Minato, Tokyo" },
  };
  return await withDbAt(E2E_ORG_SIGNUP_DATABASE_URL, async (client) => {
    const org = await client.query<{ id: string; name: string }>(
      `SELECT id, name FROM organizations ORDER BY created_at LIMIT 1`,
    );
    const owner = org.rows[0];
    if (owner === undefined) throw new Error("no organization seeded");
    expect(owner.name).not.toBe(posting.hiringOrganization.name);
    const orgId = owner.id;
    const job = await client.query<{ id: string }>(
      `INSERT INTO jobs (organization_id, title, posting, published_at)
       VALUES ($1, $2, $3::jsonb, now() - interval '7 days') RETURNING id`,
      [orgId, posting.title, JSON.stringify(posting)],
    );
    const jobId = job.rows[0]?.id;
    if (jobId === undefined) throw new Error("job insert returned no id");
    await client.query(
      `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3::jsonb)`,
      [orgId, jobId, JSON.stringify(posting)],
    );
    await client.query(
      `INSERT INTO job_external_publications
         (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
       VALUES ($1, $2, 'indexable', 1, 1, now() - interval '7 days', now() + interval '30 days')`,
      [jobId, orgId],
    );
    return { jobId, organizationName: owner.name };
  });
}

/** The job's interest records — scoped to the job, since other walks on this lane write their own. */
async function interestCount(jobId: string): Promise<number> {
  const result = await withDbAt(E2E_ORG_SIGNUP_DATABASE_URL, (client) =>
    client.query<{ n: string }>(`SELECT count(*)::text AS n FROM interests WHERE job_id = $1`, [
      jobId,
    ]),
  );
  return Number(result.rows[0]?.n ?? "0");
}

test("A public job stays visible through verification and /welcome and carries into setup", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await ensureOrganization();
  const { jobId, organizationName } = await seedPublicJob();
  const returnTo = `/search/${jobId}`;
  const interestsBefore = await interestCount(jobId);

  // The entrance reached from the public page: the job context between the
  // lockup and the card, the way back below it (D-082). The card itself is
  // the ordinary entrance.
  await page.goto(`/signin?returnTo=${encodeURIComponent(returnTo)}`);
  await expect(page.getByTestId("job-continuation-context")).toBeVisible();
  // copy-free: the title comes from the seeded job.
  await expect(page.getByTestId("job-continuation-title")).toHaveText("Larch Software Engineer");
  await expect(page.getByTestId("job-continuation-organization")).toHaveText(organizationName);
  await expect(page.getByTestId("job-continuation-back")).toHaveAttribute(
    "href",
    `/public/jobs/${jobId}`,
  );
  await expect(page.getByTestId("signin-email")).toBeVisible();

  // The first-time verify minted from that entrance lands on /welcome with
  // the job's lead and the same back link; continuing restores the job.
  const email = `magic-job-${Date.now()}@example.test`;
  const token = await seedMagicToken(email);
  const claim = await seedWelcomeClaim();
  await page.goto(verifyUrlWithClaim(token, claim, returnTo));
  await expect(page).toHaveURL(/\/welcome\?claim=/);
  await expect(page.getByTestId("welcome-created")).toContainText(email);
  await expect(page.getByTestId("welcome-lead")).toHaveText("Pick up this job at your own pace.");
  await expect(page.getByTestId("job-continuation-context")).toBeVisible();
  await expect(page.getByTestId("job-continuation-organization")).toHaveText(organizationName);
  await expect(page.getByTestId("job-continuation-back")).toHaveAttribute(
    "href",
    `/public/jobs/${jobId}`,
  );
  await expect(page.getByTestId("welcome-continue")).toHaveAttribute("href", returnTo);
  // The candidate's own job page is gated on onboarding: the gate carries
  // the job to the first step, which is what the continue measures here
  // (the walk through the three steps is public-job-acceptance's).
  await page.getByTestId("welcome-continue").click();
  await expect(page).toHaveURL(new RegExp(`/profile\\?returnTo=%2Fsearch%2F${jobId}$`));
  // Reading the entrance, the welcome and the job wrote no interest (R6).
  expect(await interestCount(jobId)).toBe(interestsBefore);
});

test("Failed registration and email link requests return focus to the submit button", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // This lane's mailer is configured, and its SMTP port is a closed one:
  // both sends are refused, and the form stays where it was.
  await page.goto("/signin?intent=register");
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("signup-email").fill(`refused-signup-${Date.now()}@example.test`);
  await page.getByTestId("signup-password").fill("refused-e2e-password-1");
  const signup = page.getByTestId("signup-submit");
  await signup.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("signin-error")).toBeVisible();
  await expect(signup).toBeEnabled();
  await expect(signup).toBeFocused();

  await page.goto("/signin");
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("magic-link-toggle").click();
  await page.getByTestId("magic-link-email").fill(`refused-link-${Date.now()}@example.test`);
  const send = page.getByTestId("magic-link-submit");
  await send.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("signin-error")).toBeVisible();
  await expect(send).toBeEnabled();
  await expect(send).toBeFocused();
});
