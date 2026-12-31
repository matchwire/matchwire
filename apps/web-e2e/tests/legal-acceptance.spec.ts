import { createHash, randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { generateSync } from "otplib";
import { E2E_LEGAL_DATABASE_URL, withDbAt } from "../helpers/db";
import { expectFieldRefusal } from "../helpers/field-refusal";
import { expectHeadingOutline } from "../helpers/heading-outline";
import { seedMagicToken, seedWelcomeClaim } from "../helpers/magic-link";
import { isolateRateLimitBucket } from "../helpers/rate-limit";
import { seedStaffInvitation } from "../helpers/session";

test.describe.configure({ mode: "serial" });

// Each scenario verifies from its own rate-limit bucket (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

const TERMS_URL = "https://legal.example/terms";
const PRIVACY_URL = "https://legal.example/privacy";
const VERSION = "rev-initial";

const founderEmail = `legal-founder-${Date.now()}@example.test`;
const founderPassword = "legal-founder-password-1";
const staffEmail = `legal-staff-${Date.now()}@example.test`;
const staffPassword = "legal-staff-password-1";
// Created by the first-session walk; the revision walk below
// reuses this person's ledger (serial mode pins the order).
const candidateEmail = `legal-candidate-${Date.now()}@example.test`;
// The founder's TOTP secret, captured off the onboarding page in the signup
// walk and reused by the invite walk's sign-in (serial mode pins the order).
let founderTotpSecret = "";

/** Seed the pending ledger row the way the /org/signup action would. */
async function seedPending(email: string, companyName: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await withDbAt(E2E_LEGAL_DATABASE_URL, (client) =>
    client.query(
      `INSERT INTO org_signup_requests
         (company_name, founder_name, email, locale, token_hash, expires_at)
       VALUES ($1, $2, $3, 'en', $4, now() + interval '24 hours')`,
      [companyName, "Cam Ellis", email, tokenHash],
    ),
  );
  return token;
}

/** The person's acceptance ledger rows, person-joined (the AC3 receipt shape). */
async function acceptanceRows(email: string) {
  const result = await withDbAt(E2E_LEGAL_DATABASE_URL, (client) =>
    client.query(
      `SELECT la.entrance, la.realm, la.document_kind, la.document_version, la.document_url
         FROM legal_acceptances la
         JOIN persons p ON p.subject_token = la.person_token
        WHERE p.email = $1
        ORDER BY la.document_kind`,
      [email],
    ),
  );
  return result.rows as {
    entrance: string;
    realm: string;
    document_kind: string;
    document_version: string;
    document_url: string;
  }[];
}

function expectCeremony(
  rows: Awaited<ReturnType<typeof acceptanceRows>>,
  realm: string,
  entrance: string,
): void {
  expect(rows).toHaveLength(2);
  expect(rows).toEqual([
    {
      entrance,
      realm,
      document_kind: "privacy",
      document_version: VERSION,
      document_url: PRIVACY_URL,
    },
    {
      entrance,
      realm,
      document_kind: "terms",
      document_version: VERSION,
      document_url: TERMS_URL,
    },
  ]);
}

/**
 * The consent face's ceremony on the staff face (D-085): open both rows in
 * new tabs (answered locally — the lane's URLs name no real host), then the
 * box enables, then consent.
 */
async function consentOnStaffFace(page: Page): Promise<void> {
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  const consentBox = page.getByTestId("org-legal-notice-consent");
  await expect(consentBox).toBeDisabled();
  await page
    .context()
    .route("https://legal.example/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<title>legal</title>" }),
    );
  for (const kind of ["terms", "privacy"] as const) {
    const popup = page.waitForEvent("popup");
    await page.getByTestId(`org-legal-notice-doc-${kind}-link`).click();
    await (await popup).close();
    await expect(page.getByTestId(`org-legal-notice-doc-${kind}-state`)).toHaveAttribute(
      "data-opened",
      "true",
    );
  }
  await expect(consentBox).toBeEnabled();
  // The empty box stops here too, in the screen's language (D-225).
  await page.getByTestId("org-legal-notice-submit").click();
  await expectFieldRefusal(
    consentBox,
    page.getByTestId("org-legal-notice-error"),
    "Check the box to continue.",
  );
  await consentBox.check();
  await expect(page.getByTestId("org-legal-notice-error")).toHaveCount(0);
  await page.getByTestId("org-legal-notice-submit").click();
}

test("Self-service signup defers both consents to the legal notice before TOTP and company setup", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const token = await seedPending(founderEmail, "Consent Labs");

  await page.goto(`/org/signup/verify?token=${encodeURIComponent(token)}`);
  // copy-free: the company name comes from the test fixture.
  await expect(page.getByTestId("org-signup-verify-company")).toHaveText("Consent Labs");
  // Password only: no consent box on the configured lane.
  await expect(page.locator("input[name=legalConsent]")).toHaveCount(0);
  await page.getByTestId("org-signup-verify-password").fill(founderPassword);
  await page.getByTestId("org-signup-verify-password-confirm").fill(founderPassword);
  await page.getByTestId("org-signup-verify-submit").click();

  // Issued with ZERO ledger rows; the first gated GET (the staff home the
  // completion redirects to) stands on the consent face — ahead of the
  // forced TOTP onboarding the organization default would otherwise show.
  await expect(page).toHaveURL(/\/org\/legal-notice\?returnTo=%2Forg$/);
  await expect(page.getByTestId("org-legal-notice-title")).toHaveText("Agreement required");
  await expect(page.getByTestId("org-legal-notice-doc-terms-link")).toHaveAttribute(
    "href",
    TERMS_URL,
  );
  await expect(page.getByTestId("org-legal-notice-doc-privacy-link")).toHaveAttribute(
    "href",
    PRIVACY_URL,
  );
  // Only the document rows count as opened, so no other link to them stands here.
  await expect(page.locator('a[href^="https://legal.example/"]')).toHaveCount(2);
  expect(await acceptanceRows(founderEmail)).toHaveLength(0);
  // Nothing else opens before the consent — the setup face included.
  await page.goto("/org/onboarding");
  await expect(page).toHaveURL(/\/org\/legal-notice$/);
  await page.goto("/company");
  await expect(page).toHaveURL(/\/org\/legal-notice\?returnTo=%2Fcompany$/);
  await page.goto("/org/legal-notice?returnTo=%2Forg");

  await consentOnStaffFace(page);
  // Consented: the destination's gate now asks for the TOTP registration.
  // Un-onboarded founder: the first-run gate's `/company` is what the hold carries back.
  await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Fcompany$/);
  // The setup card is the face's h1; its two step headings follow as h2.
  await expectHeadingOutline(page);
  expectCeremony(await acceptanceRows(founderEmail), "staff", "revision_consent");

  // Finish onboarding so the invite walk below can reach /org/members:
  // TOTP registration, then the two-step first-run chain (company → ready).
  // The founder set the password a moment ago: the start asks for none.
  await expect(page.getByTestId("onboarding-2fa-password")).toHaveCount(0);
  await page.getByTestId("onboarding-2fa-start").click();
  founderTotpSecret = (await page.getByTestId("onboarding-totp-secret").innerText()).replaceAll(
    " ",
    "",
  );
  await page.getByTestId("onboarding-2fa-code").fill(generateSync({ secret: founderTotpSecret }));
  await page.getByTestId("onboarding-2fa-activate").click();
  await expect(page).toHaveURL(/\/company$/);
  await page.getByTestId("company-first-next").click();
  await expect(page).toHaveURL(/\/org\/ready$/);
  await page.getByTestId("org-ready-home").click();
  await expect(page).toHaveURL("/org");
});

test("Invite acceptance shows the organization, role and address and defers both consents to the legal notice before onboarding", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // The founder (onboarded above) signs back in through the TOTP gate.
  await page.goto("/org/signin");
  await page.getByTestId("org-signin-email").fill(founderEmail);
  await page.getByTestId("org-signin-continue").click();
  await page.getByTestId("org-signin-password").fill(founderPassword);
  await page.getByTestId("org-signin-submit").click();
  await expect(page.getByTestId("org-signin-totp-code")).toBeVisible();
  await page.getByTestId("org-signin-totp-code").fill(generateSync({ secret: founderTotpSecret }));
  await page.getByTestId("org-signin-totp-submit").click();
  await expect(page.getByTestId("shell-nav")).toBeVisible();

  // Invite a member: the invitation is seeded directly on this lane's
  // database (the URL no longer appears on the members page, D-169; the
  // modal walk is org.spec.ts's), then accept its URL.
  const founder = (
    await withDbAt(E2E_LEGAL_DATABASE_URL, (client) =>
      client.query<{ id: string }>("SELECT id FROM persons WHERE email = $1", [founderEmail]),
    )
  ).rows[0];
  if (founder === undefined) throw new Error("the founder has no person row");
  const inviteUrl = await withDbAt(E2E_LEGAL_DATABASE_URL, (client) =>
    seedStaffInvitation(client, {
      email: staffEmail,
      role: "member",
      invitedByPersonId: founder.id,
    }),
  );

  // Drop the founder's staff session — the session the creation mints must
  // be the member's own (D-214).
  await page.request.post("/org/signout", { form: {} });
  await page.goto(inviteUrl);
  // The seat line (organization / role / address), then name + password
  // only: no consent box.
  // copy-free: the company name comes from the test fixture.
  await expect(page.getByTestId("org-invite-context-org")).toHaveText("Consent Labs");
  await expect(page.getByTestId("org-invite-context-role")).toHaveText("Member");
  await expect(page.getByTestId("org-invite-context-email")).toHaveText(staffEmail);
  await expect(page.getByTestId("org-invite-name")).toBeVisible();
  await expect(page.locator("input[name=legalConsent]")).toHaveCount(0);
  await page.getByTestId("org-invite-name").fill("Pat Ellis");
  await page.getByTestId("org-invite-password").fill(staffPassword);
  await page.getByTestId("org-invite-submit").click();
  // The creation signs the member in (no TOTP yet) and lands on /org, whose
  // first gated GET stands on the consent face, ahead of the organization's
  // TOTP requirement — never through /org/signin.
  await expect(page).toHaveURL(/\/org\/legal-notice\?returnTo=%2Forg$/);
  expect(await acceptanceRows(staffEmail)).toHaveLength(0);
  await expect(page.getByTestId("org-legal-notice-title")).toHaveText("Agreement required");
  await consentOnStaffFace(page);
  // Consented: a member's first-run step is /org/ready, whose gate asks for
  // the organization's TOTP registration.
  await expect(page).toHaveURL(/\/org\/onboarding\?returnTo=%2Forg%2Fready$/);
  await expect(page.getByTestId("onboarding-2fa-lead")).toBeVisible();
  await expectHeadingOutline(page);
  expectCeremony(await acceptanceRows(staffEmail), "staff", "revision_consent");
});

test("A new candidate consents once per document before skipping security setup and completing profile and conditions", async ({
  page,
}) => {
  test.setTimeout(120_000);

  // The registration form stands on its three arms — password, social (the
  // dummy-configured Google button renders) and the magic link — and the
  // magic link opens on BOTH arms of the entrance.
  await page.goto("/signin?intent=register");
  await expect(page.getByTestId("signup-email")).toBeVisible();
  // Both policies can be read before anything is entered.
  await expect(page.getByTestId("policy-links-terms")).toHaveAttribute("href", TERMS_URL);
  await expect(page.getByTestId("policy-links-privacy")).toHaveAttribute("href", PRIVACY_URL);
  await expect(page.getByTestId("google-signin")).toBeVisible();
  await page.getByTestId("magic-link-toggle").click();
  await expect(page.getByTestId("magic-link-email")).toBeVisible();
  await page.goto("/signin");
  await page.getByTestId("magic-link-toggle").click();
  await expect(page.getByTestId("magic-link-email")).toBeVisible();

  // Creation asks for nothing: a first-time magic-link open (the token and
  // the welcome claim seeded through helpers/magic-link.ts, which stores the
  // token the way the plugin's hashed store does — e2e has no mail capture; this
  // lane's SMTP dials nothing, and the password arm's verification mail
  // would die on it, which is why the account is created through the
  // link) creates the account with ZERO ledger rows and lands on the
  // new-account receipt.
  const token = await seedMagicToken(E2E_LEGAL_DATABASE_URL, candidateEmail);
  const claim = await seedWelcomeClaim(E2E_LEGAL_DATABASE_URL);
  await page.context().clearCookies();
  const params = new URLSearchParams({
    token,
    callbackURL: "/profile",
    newUserCallbackURL: `/welcome?claim=${encodeURIComponent(claim)}`,
    errorCallbackURL: "/signin",
  });
  await page.goto(`/api/auth/magic-link/verify?${params.toString()}`);
  await expect(page).toHaveURL(/\/welcome\?claim=/);
  expect(await acceptanceRows(candidateEmail)).toHaveLength(0);
  const markers = await withDbAt(E2E_LEGAL_DATABASE_URL, (client) =>
    client.query(
      `SELECT 1 FROM candidate_auth_verifications WHERE identifier LIKE 'legal-consent:%'`,
    ),
  );
  expect(markers.rows).toHaveLength(0);

  // The receipt's "continue" is the first gated GET: the first-consent arm
  // of the consent face (D-085) stands, carrying /profile as the return.
  await page.getByTestId("welcome-continue").click();
  await expect(page).toHaveURL(/\/legal-notice\?returnTo=%2Fprofile$/);
  await expect(page.getByTestId("legal-notice-title")).toHaveText("Agreement required");
  await expect(page.getByTestId("legal-notice-doc-terms-link")).toHaveAttribute("href", TERMS_URL);
  await expect(page.getByTestId("legal-notice-doc-privacy-link")).toHaveAttribute(
    "href",
    PRIVACY_URL,
  );
  // Nothing else opens before the consent: a deep GET bounces back here.
  await page.goto("/conditions");
  await expect(page).toHaveURL(/\/legal-notice\?returnTo=%2Fconditions$/);
  await page.goto("/legal-notice?returnTo=%2Fprofile");

  // After hydration the box cannot be pressed until both rows have been
  // opened (D-085). Pressing the hand first submits nothing: the URL stays,
  // the inline error draws under the box, focus lands on the first unopened
  // row, and nothing is recorded.
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  const consentBox = page.getByTestId("legal-notice-consent");
  await expect(consentBox).toBeDisabled();
  await page.getByTestId("legal-notice-submit").click();
  await expect(page).toHaveURL(/\/legal-notice\?returnTo=%2Fprofile$/);
  await expect(page.getByTestId("legal-notice-error")).toHaveText("Check the box to continue.");
  await expect(page.getByTestId("legal-notice-doc-terms-link")).toBeFocused();
  expect(await acceptanceRows(candidateEmail)).toHaveLength(0);

  // Each row opens the operator's text in a new tab (answered locally — the
  // lane's URLs name no real host) and its right edge turns to "opened";
  // once both are open the box enables.
  await page
    .context()
    .route("https://legal.example/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<title>legal</title>" }),
    );
  // The terms row by click, the privacy row by Enter on the focused link:
  // both are the link's own click.
  for (const kind of ["terms", "privacy"] as const) {
    const popup = page.waitForEvent("popup");
    const link = page.getByTestId(`legal-notice-doc-${kind}-link`);
    if (kind === "terms") await link.click();
    else {
      await link.focus();
      await page.keyboard.press("Enter");
    }
    await (await popup).close();
    await expect(page.getByTestId(`legal-notice-doc-${kind}-state`)).toHaveAttribute(
      "data-opened",
      "true",
    );
    await expect(page.getByTestId(`legal-notice-doc-${kind}-state`)).toContainText("Opened");
  }
  await expect(consentBox).toBeEnabled();

  // An empty box still never leaves the browser: the client's own refusal
  // draws the same sentence under the box and moves focus there (no native
  // `required`, D-225 — the server-side 400 is pinned at the integration
  // seam); nothing is recorded and the gate still stands.
  await page.getByTestId("legal-notice-submit").click();
  await expectFieldRefusal(
    consentBox,
    page.getByTestId("legal-notice-error"),
    "Check the box to continue.",
  );
  await expect(consentBox).not.toHaveAttribute("required");
  await expect(page).toHaveURL(/\/legal-notice\?returnTo=%2Fprofile$/);
  expect(await acceptanceRows(candidateEmail)).toHaveLength(0);

  // Consent → the SMS-2FA sheet (this lane has the tap, 2FA is off),
  // carrying the return; skip → /profile. The ledger holds one row per
  // document, entrance revision_consent (ADR-0202's first-consent value).
  await page.getByTestId("legal-notice-consent").check();
  await page.getByTestId("legal-notice-submit").click();
  await expect(page).toHaveURL(/\/security-setup\?returnTo=%2Fprofile$/);
  await expect(page.getByTestId("security-setup-2fa-start")).toBeVisible();
  await expect(page.getByTestId("security-setup-skip")).toBeVisible();
  expectCeremony(await acceptanceRows(candidateEmail), "candidate", "revision_consent");
  await page.getByTestId("security-setup-skip").click();
  await expect(page).toHaveURL(/\/profile$/);

  // The rest of the walk: /conditions goes straight to /ready — the walk
  // itself never offers the sheet a second time.
  await page.goto("/conditions");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("onboarding-conditions-skip").click();
  await expect(page).toHaveURL(/\/ready$/);
  await expect(page.getByTestId("ready-connect")).toBeVisible();
});

test("A returning user acknowledges revisions once and skips the notice on subsequent sign-ins", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // Make the candidate's LATEST accepted identifier differ from the lane's
  // configured rev-initial: append NEWER rows at a superseded identifier —
  // a direct INSERT (the append-only trigger forbids only UPDATE/DELETE),
  // standing in for "the operator changed MW_LEGAL_*_VERSION after this
  // acceptance" on a lane whose env is fixed for the whole run.
  await withDbAt(E2E_LEGAL_DATABASE_URL, (client) =>
    client.query(
      `INSERT INTO legal_acceptances
         (provenance, occurred_at, person_token, realm, document_kind, document_version, document_url, entrance)
       SELECT 'provided', now(), p.subject_token, 'candidate', d.kind, 'rev-superseded', d.url, 'email'
         FROM persons p,
              (VALUES ('terms', $2), ('privacy', $3)) AS d(kind, url)
        WHERE p.email = $1`,
      [candidateEmail, TERMS_URL, PRIVACY_URL],
    ),
  );

  // Sign in via a directly-seeded magic-link verification (the test-3
  // convention — e2e has no mail capture); the existing user lands on
  // callbackURL, where the session gate takes over.
  const signIn = async () => {
    const token = await seedMagicToken(E2E_LEGAL_DATABASE_URL, candidateEmail);
    const params = new URLSearchParams({
      token,
      callbackURL: "/profile",
      errorCallbackURL: "/signin",
    });
    await page.goto(`/api/auth/magic-link/verify?${params.toString()}`);
  };

  await page.context().clearCookies();
  await signIn();
  // Any page transition meets the face; the interrupted destination rides
  // along as returnTo.
  await expect(page).toHaveURL(/\/legal-notice\?returnTo=%2Fprofile$/);
  await expect(page.getByTestId("legal-notice-doc-terms-link")).toHaveAttribute("href", TERMS_URL);
  await expect(page.getByTestId("legal-notice-doc-privacy-link")).toHaveAttribute(
    "href",
    PRIVACY_URL,
  );
  // Older records exist and no RECONSENT flag → notice mode: confirm
  // button only, no consent checkbox.
  await expect(page.getByTestId("legal-notice-consent")).toHaveCount(0);
  await page.getByTestId("legal-notice-submit").click();
  // Confirming resumes the interrupted destination.
  await expect(page).toHaveURL(/\/profile$/);
  const revisionRows = await withDbAt(E2E_LEGAL_DATABASE_URL, (client) =>
    client.query(
      `SELECT la.document_kind, la.document_version, la.document_url
         FROM legal_acceptances la
         JOIN persons p ON p.subject_token = la.person_token
        WHERE p.email = $1 AND la.entrance = 'revision_notice'
        ORDER BY la.document_kind`,
      [candidateEmail],
    ),
  );
  expect(revisionRows.rows).toEqual([
    { document_kind: "privacy", document_version: VERSION, document_url: PRIVACY_URL },
    { document_kind: "terms", document_version: VERSION, document_url: TERMS_URL },
  ]);

  // Free navigation stays free after the confirmation.
  await page.goto("/conditions");
  await expect(page).toHaveURL(/\/conditions$/);

  // A fresh sign-in does not resurface the face (the ledger fold, not any
  // mutable flag, is what opens the gate).
  await page.context().clearCookies();
  await signIn();
  await expect(page).toHaveURL(/\/profile$/);
});
