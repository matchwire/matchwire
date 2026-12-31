import { randomUUID } from "node:crypto";
import { type APIResponse, expect, type Page, test } from "@playwright/test";
import { signIn, signInStaff } from "../helpers/session";

function privateHeaders(response: APIResponse) {
  expect(response.headers()["x-robots-tag"]).toContain("noindex");
  expect(response.headers()["cache-control"]).toBe("private, no-store");
}

test("private entrances, errors and protocol responses preserve their HTTP behavior and exclusion", async ({
  request,
  page,
  baseURL,
}) => {
  for (const locale of ["en", "ja", "zh-Hans", "zh-Hant"]) {
    for (const path of ["/signin", "/org/signin"]) {
      const url = `${path}?locale=${locale}&intent=register&returnTo=%2Fprofile`;
      const response = await request.get(url);
      expect(response.status()).toBe(200);
      privateHeaders(response);
      await page.goto(url);
      await expect(page.locator('head meta[name="robots"]')).toHaveAttribute("content", "noindex");
    }
  }
  for (const path of [
    "/profile",
    "/settings",
    "/org",
    "/org/profile",
    "/oauth/consent",
    "/org/oauth/consent",
    "/oauth/authorize",
    "/org/oauth/authorize",
    "/api/auth/callback/invalid",
    "/styleguide",
    "/not-a-real-route",
    "/api/settings-account",
    "/profile/export",
    "/public/jobs.data",
  ]) {
    const response = await request.get(path, { maxRedirects: 0 });
    privateHeaders(response);
    expect(response.status()).toBeLessThan(500);
    if (["/profile", "/settings", "/org", "/org/profile"].includes(path)) {
      expect(response.status()).toBe(302);
      expect(response.headers().location).toContain("signin");
    }
  }
  const unsupported = await request.post("/signin", { data: {}, maxRedirects: 0 });
  expect(unsupported.status()).toBe(415);
  privateHeaders(unsupported);
  // The Sentry tunnel reads its own body, so the browser SDK's `text/plain` envelope reaches the route: it
  // answers for the envelope (no DSN configured → 404, a DSN that is not this deployment's → 400), never 415.
  const tunnel = await request.post("/api/tunnel", {
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    data: "{}",
    maxRedirects: 0,
  });
  expect([400, 404]).toContain(tunnel.status());
  privateHeaders(tunnel);
  // The production server refuses a body over its route's ceiling before the app reads it — a plain form's
  // is 1 MiB. The dev server has no such gate, and there the app answers for the value it read.
  const oversized = await request.post("/api/locale", {
    form: { locale: "a".repeat(2 * 1024 * 1024) },
    maxRedirects: 0,
  });
  expect(oversized.status()).toBe(process.env.MW_E2E_WEB_SERVER === "prod" ? 413 : 400);
  const sized = await request.post("/api/locale", { form: { locale: "en" }, maxRedirects: 0 });
  expect(sized.status()).toBe(302);
  privateHeaders(sized);
  const discovery = await request.get("/.well-known/oauth-authorization-server/api/auth");
  expect(discovery.status()).toBe(200);
  privateHeaders(discovery);
  expect((await discovery.json()).token_endpoint).toContain("/api/auth/oauth2/token");
  // The address without a path suffix belongs to no issuer.
  const rootDiscovery = await request.get("/.well-known/oauth-authorization-server", {
    maxRedirects: 0,
  });
  expect(rootDiscovery.status()).toBe(404);
  // Neither does the auth library's own document under each realm's mount.
  for (const mount of ["/api/auth", "/api/org-auth"]) {
    const libraryDiscovery = await request.get(`${mount}/.well-known/oauth-authorization-server`, {
      maxRedirects: 0,
    });
    expect(libraryDiscovery.status()).toBe(404);
  }
  for (const method of ["GET", "HEAD"]) {
    const robots = await request.fetch("/robots.txt", { method, maxRedirects: 0 });
    expect(robots.status()).toBe(200);
    expect(robots.headers()["content-type"]).toBe("text/plain; charset=utf-8");
    privateHeaders(robots);
    expect(await robots.text()).toBe(
      method === "HEAD" ? "" : `Sitemap: ${new URL("/sitemap-jobs.xml", baseURL).href}\n`,
    );
  }
});

test("same HTML/data/resource URLs separate anonymous, candidate A, candidate B and anonymous again", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const contexts = await Promise.all(
    [0, 1, 2, 3].map(() => browser.newContext({ baseURL, locale: "en-US" })),
  );
  const [anonymous, a, b, staff] = contexts;
  const isContextMissing = !anonymous || !a || !b || !staff;
  if (isContextMissing) throw new Error("contexts missing");
  const token = randomUUID();
  const names = [`IndexingA${token}`, `IndexingB${token}`] as const;
  const emails = [`index-a-${token}@example.com`, `index-b-${token}@example.com`] as const;
  try {
    await signIn(await a.newPage(), emails[0], names[0]);
    await signIn(await b.newPage(), emails[1], names[1]);
    for (const path of ["/profile", "/profile.data", "/api/settings-account", "/profile/export"]) {
      for (const [context, own, foreign] of [
        [anonymous, -1, -1],
        [a, 0, 1],
        [b, 1, 0],
        [anonymous, -1, -1],
      ] as const) {
        const response = await context.request.get(path, { maxRedirects: 0 });
        privateHeaders(response);
        const body = await response.text();
        if (own === -1) {
          expect(body).not.toContain(names[0]);
          expect(body).not.toContain(names[1]);
          expect(body).not.toContain(emails[0]);
          expect(body).not.toContain(emails[1]);
          if (path.endsWith(".data")) {
            expect(response.status()).toBe(202);
            expect(body).toContain("signin");
          } else expect([302, 401]).toContain(response.status());
        } else {
          expect(response.status()).toBe(200);
          expect(body).toContain(path === "/api/settings-account" ? emails[own] : names[own]);
          expect(body).not.toContain(names[foreign === 0 ? 0 : 1]);
          expect(body).not.toContain(emails[foreign === 0 ? 0 : 1]);
          if (path === "/profile/export")
            expect(response.headers()["content-disposition"]).toContain("attachment");
        }
      }
    }
    const staffEmail = `index-staff-${token}@example.com`;
    await signInStaff(await staff.newPage(), staffEmail);
    for (const context of [anonymous, a, staff, anonymous]) {
      const response = await context.request.get("/api/org-settings-account", { maxRedirects: 0 });
      privateHeaders(response);
      const body = await response.text();
      if (context === staff) {
        expect(response.status()).toBe(200);
        expect(body).toContain(staffEmail);
      } else {
        expect([302, 401]).toContain(response.status());
        expect(body).not.toContain(staffEmail);
      }
    }
    for (const path of ["/org", "/org.data"]) {
      const response = await staff.request.get(path);
      expect(response.status()).toBe(200);
      privateHeaders(response);
    }
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

/**
 * What the page's own `fetch` of `path` got: the address and cookies an `<img>` on that page sends. With
 * `stored` the browser may answer only from what it has kept (`only-if-cached`): the app is never asked, and
 * `null` means the browser holds nothing it may reuse under the cookies it has now.
 */
async function pageFetch(page: Page, path: string, mode: "ask" | "stored" = "ask") {
  return await page.evaluate(
    async ([target, isStoredOnly]) => {
      try {
        const response = await fetch(
          target,
          isStoredOnly ? { cache: "only-if-cached", mode: "same-origin" } : {},
        );
        await response.arrayBuffer();
        if (isStoredOnly && response.status === 504) return null;
        return {
          status: response.status,
          cacheControl: response.headers.get("cache-control"),
          vary: response.headers.get("vary"),
          robots: response.headers.get("x-robots-tag"),
        };
      } catch {
        return null;
      }
    },
    [path, mode === "stored"] as const,
  );
}

test("a link row's icon stays in the browser that asked and is reused only under the cookies it asked with", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // The lane's server reaches no outside host, so the route answers its bundled default icon: this walks the
  // one-hour declaration. The seven-day one is read through the same policy in `api-favicon.integration.test.ts`.
  const icon = "/api/favicon?domain=icon.e2e.invalid";
  const token = randomUUID();
  await signIn(page, `icon-a-${token}@example.com`, `IconA${token}`);
  const first = await pageFetch(page, icon);
  expect(first).toEqual({
    status: 200,
    cacheControl: "private, max-age=3600",
    vary: expect.stringMatching(/(^|,\s*)cookie(\s*,|$)/i),
    robots: expect.stringContaining("noindex"),
  });
  expect((await pageFetch(page, icon, "stored"))?.status).toBe(200);

  await page.request.post("/signout", { form: {} });
  expect(await pageFetch(page, icon, "stored")).toBeNull();
  await signIn(page, `icon-b-${token}@example.com`, `IconB${token}`);
  expect(await pageFetch(page, icon, "stored")).toBeNull();
  expect((await pageFetch(page, icon))?.status).toBe(200);
  expect((await pageFetch(page, icon, "stored"))?.status).toBe(200);

  await page.request.post("/signout", { form: {} });
  expect(await pageFetch(page, icon, "stored")).toBeNull();
  expect(await pageFetch(page, icon)).toMatchObject({
    status: 401,
    cacheControl: "private, no-store",
    robots: expect.stringContaining("noindex"),
  });
});
