import { createHash, randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { E2E_PASSWORD, E2E_STAFF_PASSWORD, seedStaffAccount, signIn } from "../helpers/session";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

/** Off-origin, like the integration tests' fixture — consent is where the walk stops. */
const REDIRECT_URI = "https://client.example/callback";

function pkceChallenge(): string {
  return createHash("sha256")
    .update(`verifier-${randomUUID()}-${randomUUID()}`)
    .digest("base64url");
}

async function registerClient(page: Page, registerPath: string): Promise<string> {
  const response = await page.request.post(registerPath, {
    data: {
      client_name: "E2E MCP Client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
    },
  });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { client_id: string };
  expect(body.client_id).toBeTruthy();
  return body.client_id;
}

function authorizeUrl(
  authorizePath: string,
  clientId: string,
  extra: Record<string, string> = {},
): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    code_challenge: pkceChallenge(),
    code_challenge_method: "S256",
    state: `state-${randomUUID().slice(0, 8)}`,
    ...extra,
  });
  return `${authorizePath}?${params.toString()}`;
}

/**
 * A submit before React attaches is a plain document POST whose redirect the
 * browser follows itself — a walk that would pass with the fix removed. The
 * entrance frame around both sign-in screens sets `data-hydrated` from an
 * effect (the same beacon the VRT lane settles on), so waiting on it makes
 * the submission the client navigation this test exists to exercise.
 */
async function expectEntranceHydrated(page: Page): Promise<void> {
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
}

/** Every request whose URL names the trampoline or the endpoint, recorded from this call on. */
function collectAuthorizeRequests(page: Page): URL[] {
  const seen: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.includes("/oauth2/authorize") || url.pathname.includes("/oauth/authorize")) {
      seen.push(url);
    }
  });
  return seen;
}

function expectDocumentReach(seen: URL[], endpointPath: string, trampolinePath: string): void {
  const endpoint = seen.filter((url) => url.pathname.includes("/oauth2/authorize"));
  // (a) the endpoint was reached on its exact path — as a document.
  expect(endpoint.filter((url) => url.pathname === endpointPath).length).toBeGreaterThanOrEqual(1);
  // (b)(c) never as a `.data` fetch, never carrying `_routes`.
  expect(endpoint.filter((url) => url.pathname.endsWith(".data")).map(String)).toEqual([]);
  expect(endpoint.filter((url) => url.searchParams.has("_routes")).map(String)).toEqual([]);
  // (d) the trampoline WAS called on its `.data` URL: proof the walk went
  // through the sign-in action's client navigation, the path that breaks
  // without the document redirect. Without this line the walk stays green
  // with the fix removed whenever the submit happens to be a document POST.
  expect(
    seen.filter((url) => url.pathname === `${trampolinePath}.data`).length,
  ).toBeGreaterThanOrEqual(1);
}

test("Candidate password sign-in advances MCP authorization to consent", async ({ page }) => {
  const email = `mcp-oauth-${randomUUID().slice(0, 8)}@example.com`;
  await signIn(page, email, "MCP OAuth Candidate");
  await page.request.post("/signout", { form: {} });
  const clientId = await registerClient(page, "/api/auth/oauth2/register");

  await page.goto(authorizeUrl("/api/auth/oauth2/authorize", clientId));
  await expect(page).toHaveURL(/\/signin\?returnTo=%2Foauth%2Fauthorize%3F/);

  // Record from the sign-in screen on, so the initial `page.goto` above is
  // not what satisfies (a).
  const seen = collectAuthorizeRequests(page);
  await expectEntranceHydrated(page);
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(E2E_PASSWORD);
  await page.getByTestId("signin-submit").click();

  await expect(page).toHaveURL(/\/oauth\/consent\?/);
  await expect(page.getByTestId("oauth-consent-approve")).toBeVisible();
  expectDocumentReach(seen, "/api/auth/oauth2/authorize", "/oauth/authorize");
});

test("Staff password sign-in advances MCP authorization to consent", async ({ page }) => {
  const email = `mcp-oauth-staff-${randomUUID().slice(0, 8)}@example.com`;
  await withDb((client) => seedStaffAccount(client, email, "MCP OAuth Staff"));
  const clientId = await registerClient(page, "/api/org-auth/oauth2/register");

  await page.goto(
    authorizeUrl("/api/org-auth/oauth2/authorize", clientId, { scope: "posting:read" }),
  );
  await expect(page).toHaveURL(/\/org\/signin\?returnTo=%2Forg%2Foauth%2Fauthorize%3F/);

  const seen = collectAuthorizeRequests(page);
  await expectEntranceHydrated(page);
  await page.getByTestId("org-signin-email").fill(email);
  await page.getByTestId("org-signin-continue").click();
  await page.getByTestId("org-signin-password").fill(E2E_STAFF_PASSWORD);
  await page.getByTestId("org-signin-submit").click();

  await expect(page).toHaveURL(/\/org\/oauth\/consent\?/);
  await expect(page.getByTestId("org-oauth-consent-approve")).toBeVisible();
  expectDocumentReach(seen, "/api/org-auth/oauth2/authorize", "/org/oauth/authorize");
});

test("a native consent post grants only the selected reads before scripts load", async ({
  page,
  browser,
}) => {
  const clientId = await registerClient(page, "/api/auth/oauth2/register");
  await signIn(page, `connect-${randomUUID()}@example.com`, "Read only");
  const noScript = await browser.newPage({
    javaScriptEnabled: false,
    storageState: await page.context().storageState(),
  });
  try {
    await noScript.goto(
      new URL(
        authorizeUrl("/api/auth/oauth2/authorize", clientId, {
          scope: "profile:read profile:write offline_access",
        }),
        page.url(),
      ).href,
    );
    // CSS alone picks the button's label: view and act first, view only after.
    const labels = noScript.getByTestId("oauth-consent-approve").locator("span > span");
    await expect(labels).toHaveCount(2);
    await expect(labels.nth(0)).toBeVisible();
    await expect(labels.nth(1)).toBeHidden();
    await noScript.getByTestId("oauth-consent-act").uncheck();
    await expect(labels.nth(0)).toBeHidden();
    await expect(labels.nth(1)).toBeVisible();
    // Forward the browser's native form once. Stop at the 302 so the browser
    // never follows a redirect to the off-origin fixture.
    let status = 0;
    let location = "";
    await noScript.route("**/oauth/consent**", async (route) => {
      const result = await route.fetch({ maxRedirects: 0 });
      status = result.status();
      location = result.headers().location ?? "";
      await route.fulfill({ body: "Done" });
    });
    await noScript.getByTestId("oauth-consent-approve").click();
    expect(status).toBe(302);
    expect(location).toMatch(/^https:\/\/client\.example\/callback\?.*code=/);
    const stored = await withDb((client) =>
      client.query<{ scopes: string[] }>(
        "SELECT scopes FROM candidate_auth_oauth_consents WHERE client_id = $1",
        [clientId],
      ),
    );
    expect(stored.rows[0]?.scopes.sort()).toEqual(["offline_access", "profile:read"]);
  } finally {
    await noScript.close();
  }
});
