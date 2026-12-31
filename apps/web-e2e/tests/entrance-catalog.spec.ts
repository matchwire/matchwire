import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import {
  countRestRequests,
  expectEntrancesDrawn,
  LOCALES,
  type Locale,
  pinLocale,
  rawKeys,
  REST_CATALOG,
} from "../helpers/entrance-catalog";
import { expectHydrated } from "../helpers/hydration";
import { E2E_PASSWORD, E2E_STAFF_PASSWORD, signIn, signInStaff } from "../helpers/session";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

/**
 * The sign-up entrances carry the entrance namespaces only (ADR-0099). These walks start on an
 * entrance document, leave it by a client transition, and read what the pages outside say: the
 * visitor's own locale, no raw key, the rest of the catalog requested once — and, when that request
 * fails, the destination reached as a document. Each locale loop pins a cookie to test the
 * selected language and its fallback chain under the same English browser.
 */

const LOCALES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../web/app/locales");

function catalogValue(locale: Locale, namespace: string, key: string): string {
  let node: unknown = JSON.parse(
    readFileSync(join(LOCALES_DIR, locale, `${namespace}.json`), "utf8"),
  );
  for (const part of key.split(".")) node = (node as Record<string, unknown>)[part];
  if (typeof node !== "string" || node === "") throw new Error(`${locale} ${namespace}:${key}`);
  return node;
}

/** A client transition to a path no link on the page leads to. */
async function clientNavigate(page: Page, path: string): Promise<void> {
  await page.evaluate((to) => {
    const router = (
      window as unknown as { __reactRouterDataRouter: { navigate(to: string): void } }
    ).__reactRouterDataRouter;
    router.navigate(to);
  }, path);
}

async function candidateSignInFromEntrance(page: Page, email: string): Promise<void> {
  await page.goto("/signin");
  await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
  // The entrance has no hydration beacon: a submit that lands before React attached posts as a
  // document and would prove nothing about the client transition, so wait for the menu to answer.
  await expect(async () => {
    await page.getByTestId("locale-switcher").click();
    await expect(page.getByTestId(/^locale-option-/).first()).toBeVisible({ timeout: 1500 });
  }).toPass();
  await page.keyboard.press("Escape");
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(E2E_PASSWORD);
  await page.getByTestId("signin-submit").click();
  await expect(page).toHaveURL("/");
  await expectHydrated(page);
}

test.describe("candidate sign-in loads translations in the selected language before navigation", () => {
  const email = `entrance-candidate-${randomUUID().slice(0, 8)}@example.com`;

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage({ locale: "en-US" });
    await signIn(page, email, "Entrance Candidate");
    await page.close();
  });

  for (const locale of LOCALES) {
    test(`${locale}: home, settings tabs and /ready show no raw keys and fetch the remaining catalog once`, async ({
      page,
      context,
      baseURL,
    }) => {
      test.setTimeout(120_000);
      await pinLocale(context, baseURL as string, locale);
      const rest = countRestRequests(page);
      await candidateSignInFromEntrance(page, email);

      // Still the entrance document: the transition was a client one, and the rest arrived once.
      await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      expect(rest.count()).toBe(1);
      expect(await rawKeys(page)).toEqual([]);

      await page.getByTestId("shell-context-trigger").click();
      await page.getByTestId("shell-settings").click();
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await page.getByTestId("settings-tab-connections").click();
      await expect(page).toHaveURL(/settings=connections$/);
      expect(await rawKeys(page)).toEqual([]);
      await page.getByTestId("settings-tab-notifications").click();
      await expect(
        page
          .getByTestId("settings-modal")
          .getByText(catalogValue(locale, "notifications", "kinds.message_received")),
      ).toBeVisible();
      expect(await rawKeys(page)).toEqual([]);
      await page.keyboard.press("Escape");

      await clientNavigate(page, "/ready");
      await expect(
        page.getByTestId("onboarding-ready").getByRole("heading", { level: 1 }),
      ).toHaveText(catalogValue(locale, "onboarding", "header.title"));
      expect(await rawKeys(page)).toEqual([]);

      await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
      expect(rest.count()).toBe(1);
    });
  }

  test("the control detects a raw key when the onboarding namespace arrives empty", async ({
    page,
  }) => {
    // An empty namespace passes the shape check, so the missing translation reaches the UI.
    await page.route(REST_CATALOG, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, Record<string, unknown>>;
      for (const locale of Object.keys(body)) body[locale] = { ...body[locale], onboarding: {} };
      await route.fulfill({ response, json: body });
    });
    await candidateSignInFromEntrance(page, email);
    await clientNavigate(page, "/ready");
    await expect(page.getByTestId("onboarding-ready")).toBeVisible();
    expect(await rawKeys(page)).toContain("header.title");
  });

  for (const failure of ["abort", "not-found", "broken"] as const) {
    test(`a failed catalog fetch (${failure}) loads the destination as a document`, async ({
      page,
    }) => {
      await page.route(REST_CATALOG, async (route) => {
        if (failure === "abort") await route.abort();
        else if (failure === "not-found") await route.fulfill({ status: 404, body: "" });
        // Missing whole namespaces invalidates the response and forces a document load.
        else await route.fulfill({ status: 200, json: { en: { home: {} } } });
      });
      await page.goto("/signin");
      await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
      await expect(async () => {
        await page.getByTestId("locale-switcher").click();
        await expect(page.getByTestId(/^locale-option-/).first()).toBeVisible({ timeout: 1500 });
      }).toPass();
      await page.keyboard.press("Escape");
      await page.getByTestId("signin-email").fill(email);
      await page.getByTestId("signin-password").fill(E2E_PASSWORD);
      await page.getByTestId("signin-submit").click();

      // The destination was reached as a document: the server rendered it with every namespace.
      await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "full");
      await expect(page).toHaveURL("/");
      await expectHydrated(page);
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      expect(await rawKeys(page)).toEqual([]);
    });
  }
});

test.describe("staff sign-in from /org/signin to /org", () => {
  const email = `entrance-staff-${randomUUID().slice(0, 8)}@example.com`;

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage({ locale: "en-US" });
    await signInStaff(page, email, "Entrance Staff");
    await page.request.post("/org/signout", { form: {} });
    await page.close();
  });

  for (const locale of LOCALES) {
    test(`${locale}: /org shows no raw keys and fetches the remaining catalog once`, async ({
      page,
      context,
      baseURL,
    }) => {
      test.setTimeout(120_000);
      await pinLocale(context, baseURL as string, locale);
      const rest = countRestRequests(page);
      await page.goto("/org/signin");
      await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
      await expect(async () => {
        await page.getByTestId("locale-switcher").click();
        await expect(page.getByTestId(/^locale-option-/).first()).toBeVisible({ timeout: 1500 });
      }).toPass();
      await page.keyboard.press("Escape");
      await page.getByTestId("org-signin-email").fill(email);
      await page.getByTestId("org-signin-continue").click();
      await page.getByTestId("org-signin-password").fill(E2E_STAFF_PASSWORD);
      await page.getByTestId("org-signin-submit").click();
      await expect(page).toHaveURL(/\/org$|\/org\/ready$/);
      await expectHydrated(page);

      await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      expect(await rawKeys(page)).toEqual([]);
      expect(rest.count()).toBe(1);
    });
  }
});

test.describe("entrance rendering", () => {
  // This lane's server has no mailer and no self sign-up: it draws these two. The signup lane draws
  // `/reset-password`, `/org/signup`, `/org/signup/verify` and `/welcome`
  // (entrance-catalog-signup-lane.spec.ts, signin-magic-link.spec.ts).
  for (const locale of LOCALES) {
    test(`${locale}: /signin and /org/signin hydrate with the entrance tier and locale chain`, async ({
      page,
      context,
      baseURL,
    }) => {
      test.setTimeout(120_000);
      await pinLocale(context, baseURL as string, locale);
      await expectEntrancesDrawn(page, locale, [
        "/signin",
        "/signin?intent=register",
        "/org/signin",
      ]);
    });
  }

  test("the theme button shows and announces the current mode before and after hydration", async ({
    page,
    context,
    baseURL,
  }) => {
    // The pill's name is the catalog's `shell:theme.pillLabel` with the mode's
    // own catalog word interpolated — read from the catalog, never retyped.
    const pillName = (mode: "auto" | "dark"): string =>
      catalogValue("en", "shell", "theme.pillLabel").replace(
        "{mode}",
        catalogValue("en", "shell", `theme.${mode}`),
      );
    await page.goto("/signin");
    const pill = page.getByTestId("theme-pill");
    await expect(pill).toHaveText(catalogValue("en", "shell", "theme.auto"));
    await expect(pill).toHaveAccessibleName(pillName("auto"));
    expect((await pill.innerText()).trim()).not.toBe("");
    await expect(page.getByRole("button", { name: pillName("auto") })).toBeVisible();
    await context.addCookies([{ name: "mw_theme", value: "dark", url: baseURL as string }]);
    const document = await (await page.request.get("/signin")).text();
    expect(document).toContain(`aria-label="${pillName("dark")}"`);
    // copy-free: the obsolete HTML attribute omits the mode from the accessible name
    expect(document).not.toContain(
      `aria-label="${catalogValue("en", "shell", "theme.sectionLabel")}"`,
    );
    await page.goto("/signin");
    await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
    await expect(pill).toHaveText(catalogValue("en", "shell", "theme.dark"));
    await expect(pill).toHaveAccessibleName(pillName("dark"));
  });
});
