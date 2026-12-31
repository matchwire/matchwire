import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { holdPosts } from "../helpers/held-posts";
import { E2E_STAFF_PASSWORD, personByEmail, signInStaff } from "../helpers/session";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

const RUN = randomUUID().slice(0, 8);
const ADMIN_EMAIL = `sso-admin-${RUN}@example.com`;
const UI_DOMAIN = `sso-ui-${RUN}.example`;
const SAML_UI_DOMAIN = `sso-saml-ui-${RUN}.example`;
const HELD_DOMAIN = `sso-held-${RUN}.example`;
const ROUTED_DOMAIN = `sso-routed-${RUN}.example`;
const ROUTED_PROVIDER_ID = `google-e2e${RUN}`;

const SAML_E2E_CERT = Buffer.from(`sso-e2e-cert-${RUN}`).toString("base64");
const samlIdpMetadata = (entityId: string, entryPoint: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${entityId}">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
        <ds:X509Data><ds:X509Certificate>${SAML_E2E_CERT}</ds:X509Certificate></ds:X509Data>
      </ds:KeyInfo>
    </md:KeyDescriptor>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${entryPoint}"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

async function seedAdminMembership(email: string): Promise<void> {
  const person = await personByEmail(email);
  await withDb((client) =>
    client.query(
      // DO UPDATE, not DO NOTHING: signInStaff already seated this person as a
      // `member`, and a silent no-op here would leave /org/auth 403 —
      // failing as a missing locator, which never looks like a role problem.
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'admin', now())
       ON CONFLICT (organization_id, person_id) DO UPDATE SET role = EXCLUDED.role`,
      [person.organizationId, person.id],
    ),
  );
}

test.afterAll(async () => {
  await withDb((client) =>
    client.query("DELETE FROM staff_auth_sso_providers WHERE domain LIKE $1", [`sso-%${RUN}%`]),
  );
});

test("admin registers, lists (secret never re-shown), and deletes an IdP on /org/auth", async ({
  page,
}) => {
  await signInStaff(page, ADMIN_EMAIL, "SSO Admin");
  await seedAdminMembership(ADMIN_EMAIL);

  await page.goto("/org/auth");
  // The fetcher rail needs hydration; a pre-hydration submit would navigate.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("org-sso-empty")).toBeVisible();

  await expect(page.getByTestId("org-sso-domain")).toHaveCount(0);
  // The modal has no Radix trigger. Closed, it hands focus back to the
  // button that opened it (D-361) — the keyboard's place is not lost to the
  // top of the page. The close waits for the modal to hold focus first.
  const addOpen = page.getByTestId("org-sso-add-open");
  const addModal = page.getByTestId("org-sso-add-modal");
  await addOpen.focus();
  await page.keyboard.press("Enter");
  await expect(addModal.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(addModal).toHaveCount(0);
  await expect(addOpen).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(addModal).toBeVisible();
  await page.getByTestId("org-sso-domain").fill(UI_DOMAIN);
  await page.getByTestId("org-sso-client-id").fill("ui-client-id");
  await page.getByTestId("org-sso-client-secret").fill("ui-client-secret");
  // The in-flight face: hold the rail's POST at the
  // network until the face has been read — the pressed submit button spins and
  // is disabled, the domain field is disabled, and exactly one POST leaves.
  const heldRegister = await holdPosts(page, "**/org/auth.data*");
  await page.getByTestId("org-sso-register").click();
  await expect(page.getByTestId("org-sso-register")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("org-sso-register")).toBeDisabled();
  await expect(page.getByTestId("org-sso-domain")).toBeDisabled();
  await expect.poll(() => heldRegister.count()).toBe(1);
  await heldRegister.release();

  // A completed registration closes the modal; the show-once card on the
  // page carries the callback URL to paste into the IdP app.
  await expect(addModal).toHaveCount(0);
  // The completed close returns to the same button.
  await expect(addOpen).toBeFocused();
  await expect(page.getByTestId("org-sso-registered")).toContainText(UI_DOMAIN);
  // copy-free: the callback path is part of the generated URL.
  await expect(page.getByTestId("org-sso-registered")).toContainText("/api/org-auth/sso/callback/");
  const entry = page.getByTestId("org-sso-provider").filter({ hasText: UI_DOMAIN });
  await expect(entry).toHaveCount(1);
  // copy-free: the client ID comes from the test form.
  await expect(entry).toContainText("ui-client-id");
  await expect(entry).toContainText("Google Workspace");
  // The client secret never renders after registration.
  // copy-free: the secret entered in the form must stay hidden.
  await expect(page.locator("body")).not.toContainText("ui-client-secret");

  // Delete through the two-step confirm; the list returns to empty.
  await entry
    .getByRole("button")
    .filter({ hasText: /Delete/ })
    .first()
    .click();
  // The question carries the provider's domain: it folds inside the row (D-316).
  await expectTypedValuesFold(page, ["sso-delete-question"]);
  await entry.locator('[data-testid^="org-sso-delete-submit-"]').click();
  // The delete completes on the fetcher rail: completion toast, no Banner.
  await expect(page.getByTestId("toast")).toContainText("IdP deleted");
  await expect(page.getByTestId("org-sso-provider")).toHaveCount(0);
  // The row left with its pressed hand: the focus is on the card it stood in.
  await expect(page.getByRole("group", { name: "Single sign-on" })).toBeFocused();
});

test("admin registers a SAML IdP by metadata paste and the show-once card carries the SP URLs", async ({
  page,
}) => {
  await signInStaff(page, ADMIN_EMAIL, "SSO Admin");
  await seedAdminMembership(ADMIN_EMAIL);

  await page.goto("/org/auth");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("org-sso-add-open").click();
  await page.getByTestId("org-sso-type").selectOption("saml");
  // The SAML form swaps the client credentials for a metadata paste box.
  await expect(page.getByTestId("org-sso-client-id")).toHaveCount(0);
  await page.getByTestId("org-sso-domain").fill(SAML_UI_DOMAIN);
  await page
    .getByTestId("org-sso-metadata")
    .fill(samlIdpMetadata("https://e2e-idp.example/metadata", "https://e2e-idp.example/sso"));
  await page.getByTestId("org-sso-register").click();

  // The modal closes; the show-once card carries the IdP-side setup values.
  await expect(page.getByTestId("org-sso-add-modal")).toHaveCount(0);
  await expect(page.getByTestId("org-sso-registered")).toContainText(SAML_UI_DOMAIN);
  await expect(page.getByTestId("org-sso-registered")).toContainText(
    // copy-free: the metadata URL includes a provider ID.
    "/api/org-auth/sso/saml2/sp/metadata?providerId=",
  );
  await expect(page.getByTestId("org-sso-registered")).toContainText(
    // copy-free: the endpoint path comes from the generated ACS URL.
    "/api/org-auth/sso/saml2/sp/acs/",
  );
  const entry = page.getByTestId("org-sso-provider").filter({ hasText: SAML_UI_DOMAIN });
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText("SAML");
  // copy-free: the metadata URL comes from the test form.
  await expect(entry).toContainText("https://e2e-idp.example/metadata");

  // Delete through the two-step confirm; the entry goes away.
  await entry
    .getByRole("button")
    .filter({ hasText: /Delete/ })
    .first()
    .click();
  await entry.locator('[data-testid^="org-sso-delete-submit-"]').click();
  // The delete completes on the fetcher rail: completion toast, no Banner.
  await expect(page.getByTestId("toast")).toContainText("IdP deleted");
  await expect(
    page.getByTestId("org-sso-provider").filter({ hasText: SAML_UI_DOMAIN }),
  ).toHaveCount(0);
});

test("Holding Enter to submit an allowed domain posts once and leaves Add focused until a new press", async ({
  page,
}) => {
  await signInStaff(page, ADMIN_EMAIL, "SSO Admin");
  await seedAdminMembership(ADMIN_EMAIL);

  await page.goto("/org/auth");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const addOpen = page.getByTestId("org-sso-add-open");
  const addModal = page.getByTestId("org-sso-add-modal");
  await addOpen.focus();
  await page.keyboard.press("Enter");
  await expect(addModal.locator(":focus")).toHaveCount(1);
  await page.getByTestId("org-sso-domain").fill(HELD_DOMAIN);
  await page.getByTestId("org-sso-client-id").fill("held-client-id");
  await page.getByTestId("org-sso-client-secret").fill("held-client-secret");
  await page.getByTestId("org-sso-domain").focus();

  let posts = 0;
  const countPost = (request: { method: () => string; url: () => string }) => {
    if (request.method() === "POST" && request.url().includes("/org/auth.data")) posts += 1;
  };
  page.on("request", countPost);
  // Every later arrival of the modal on the page: one that opened and closed
  // again between two reads would be missed by a count taken afterwards.
  await page.evaluate(() => {
    const seen = { arrivals: 0 };
    (window as unknown as { __ssoModal: typeof seen }).__ssoModal = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          const selector = '[data-testid="org-sso-add-modal"]';
          if (node.matches(selector) || node.querySelector(selector) !== null) seen.arrivals += 1;
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  const until = Date.now() + 2400;
  await page.keyboard.down("Enter");
  while (Date.now() < until) {
    await page.waitForTimeout(30);
    await page.keyboard.down("Enter");
  }
  await page.keyboard.up("Enter");
  page.off("request", countPost);

  await expect(page.getByTestId("org-sso-registered")).toContainText(HELD_DOMAIN);
  await expect(addModal).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __ssoModal: { arrivals: number } }).__ssoModal.arrivals,
    ),
  ).toBe(0);
  expect(posts).toBe(1);
  await expect(addOpen).toBeFocused();
  const registered = await withDb((client) =>
    client.query("SELECT 1 FROM staff_auth_sso_providers WHERE domain = $1", [HELD_DOMAIN]),
  );
  expect(registered.rowCount).toBe(1);

  // The key came up: the next Enter is a fresh press, and opens the face.
  await page.keyboard.press("Enter");
  await expect(addModal).toBeVisible();

  await withDb((client) =>
    client.query("DELETE FROM staff_auth_sso_providers WHERE domain = $1", [HELD_DOMAIN]),
  );
});

test("Holding Enter on Add opens the dialog without submitting and keeps focus on the type selector", async ({
  page,
}) => {
  await signInStaff(page, ADMIN_EMAIL, "SSO Admin");
  await seedAdminMembership(ADMIN_EMAIL);

  await page.goto("/org/auth");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const summary = page.getByTestId("org-sso-add-error-summary");
  let posts = 0;
  const countPost = (request: { method: () => string; url: () => string }) => {
    if (request.method() === "POST" && request.url().includes("/org/auth.data")) posts += 1;
  };
  page.on("request", countPost);
  // Every arrival of the refusal on the page: one that came and was replaced
  // between two reads would be missed by a count taken afterwards. And every
  // Enter that reached the type select: what a browser does with one there is
  // its own (macOS sends the form, Linux and Windows open the list), so the
  // key is counted where it arrives, not by what follows it.
  await page.evaluate(() => {
    const seen = { arrivals: 0, reached: 0 };
    (window as unknown as { __ssoRefusal: typeof seen }).__ssoRefusal = seen;
    document.addEventListener("keydown", (event) => {
      const onTheSelect =
        event.target instanceof Element && event.target.matches('[data-testid="org-sso-type"]');
      if (event.key === "Enter" && onTheSelect) seen.reached += 1;
    });
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          const selector = '[data-testid="org-sso-add-error-summary"]';
          if (node.matches(selector) || node.querySelector(selector) !== null) seen.arrivals += 1;
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.getByTestId("org-sso-add-open").focus();
  const until = Date.now() + 2400;
  await page.keyboard.down("Enter");
  while (Date.now() < until) {
    await page.waitForTimeout(30);
    await page.keyboard.down("Enter");
  }
  await page.keyboard.up("Enter");
  page.off("request", countPost);

  await expect(page.getByTestId("org-sso-add-modal")).toBeVisible();
  await expect(page.getByTestId("org-sso-type")).toBeFocused();
  const seen = () =>
    page.evaluate(
      () =>
        (window as unknown as { __ssoRefusal: { arrivals: number; reached: number } }).__ssoRefusal,
    );
  expect(await seen()).toEqual({ arrivals: 0, reached: 0 });
  await expect(summary).toHaveCount(0);
  expect(posts).toBe(0);

  // The key came up: the next Enter is a fresh press, and reaches the select.
  await page.keyboard.press("Enter");
  expect((await seen()).reached).toBe(1);
});

test("a registered domain routes the identify step to SSO — no password prompt", async ({
  page,
  baseURL,
}) => {
  // A provider whose authorization endpoint is THIS origin's /org/signin:
  // the browser lands back on a first-party page carrying the OAuth query,
  // which is exactly the observable "SSO started" signal.
  const origin = baseURL ?? "http://localhost:5173";
  const config = {
    issuer: "https://accounts.google.com",
    clientId: "e2e-routed-client",
    clientSecret: "e2e-routed-secret",
    authorizationEndpoint: `${origin}/org/signin`,
    tokenEndpoint: `${origin}/e2e-idp/token`,
    tokenEndpointAuthentication: "client_secret_post",
    jwksEndpoint: `${origin}/e2e-idp/jwks`,
    discoveryEndpoint: `${origin}/e2e-idp/.well-known/openid-configuration`,
    pkce: true,
    scopes: ["openid", "email", "profile"],
    mapping: {
      id: "sub",
      email: "email",
      emailVerified: "email_verified",
      name: "name",
      image: "hd",
    },
    overrideUserInfo: false,
  };
  await withDb(async (client) => {
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no seeded organization");
    await client.query(
      `INSERT INTO staff_auth_sso_providers (organization_id, provider_id, issuer, domain, oidc_config)
         VALUES ($1, $2, $3, $4, $5)`,
      [organization.id, ROUTED_PROVIDER_ID, config.issuer, ROUTED_DOMAIN, JSON.stringify(config)],
    );
  });

  // No staff session may linger from earlier tests.
  await page.request.post("/org/signout", { form: {} });
  await page.goto("/org/signin");
  await page.getByTestId("org-signin-email").fill(`someone@${ROUTED_DOMAIN}`);
  await page.getByTestId("org-signin-continue").click();

  // The browser followed the SSO redirect: the OAuth authorization query is
  // on the URL, and the per-provider callback is the registered redirect.
  await page.waitForURL((url) => url.searchParams.get("client_id") === "e2e-routed-client");
  const url = new URL(page.url());
  expect(url.searchParams.get("state")).toBeTruthy();
  expect(url.searchParams.get("redirect_uri")).toBe(
    `${origin}/api/org-auth/sso/callback/${ROUTED_PROVIDER_ID}`,
  );
  expect(url.searchParams.get("login_hint")).toBe(`someone@${ROUTED_DOMAIN}`);
});

test("an unregistered domain falls back to the password step and signs in", async ({ page }) => {
  await page.request.post("/org/signout", { form: {} });
  await page.goto("/org/signin");
  await page.getByTestId("org-signin-email").fill(ADMIN_EMAIL);
  // No password field on the identify step — it appears only after the
  // server rules out SSO routing for the domain.
  await expect(page.getByTestId("org-signin-password")).toHaveCount(0);
  await page.getByTestId("org-signin-continue").click();
  await expect(page.getByTestId("org-signin-identified-email")).toHaveText(ADMIN_EMAIL);
  await page.getByTestId("org-signin-password").fill(E2E_STAFF_PASSWORD);
  await page.getByTestId("org-signin-submit").click();
  await expect(page).toHaveURL(/\/org$/);
});
