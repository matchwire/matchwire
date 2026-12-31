import { type BrowserContext, expect, type Page } from "@playwright/test";

/** Shared reads for the entrance-tier walks (ADR-0099). */

export type Locale = "en" | "ja" | "zh-Hans" | "zh-Hant";
export const LOCALES: readonly Locale[] = ["en", "ja", "zh-Hans", "zh-Hant"];

/** The address the rest of an entrance document's catalog is served at. */
export const REST_CATALOG = /\/api\/i18n\//;

/**
 * Text and labels that are a bare catalog key: a dotted path and nothing else, which is what the page
 * shows when a namespace never arrived.
 */
export async function rawKeys(page: Page): Promise<string[]> {
  return await page.evaluate(() => {
    const keyShape = /^(?:[a-z][A-Za-z]*:)?[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_]+)+$/;
    const found: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent === null || parent.closest("script,style") !== null) continue;
      const text = (node.textContent ?? "").trim();
      if (keyShape.test(text)) found.push(text);
    }
    for (const element of document.body.querySelectorAll("[aria-label],[title],[placeholder]")) {
      for (const name of ["aria-label", "title", "placeholder"]) {
        const value = (element.getAttribute(name) ?? "").trim();
        if (keyShape.test(value)) found.push(`${name}=${value}`);
      }
    }
    return found;
  });
}

export async function pinLocale(
  context: BrowserContext,
  baseURL: string,
  locale: Locale,
): Promise<void> {
  await context.addCookies([{ name: "mw_locale", value: locale, url: baseURL }]);
}

export function countRestRequests(page: Page): { count: () => number } {
  let seen = 0;
  page.on("request", (request) => {
    if (REST_CATALOG.test(request.url())) seen += 1;
  });
  return { count: () => seen };
}

/** What the browser says when the server's markup and the first client render disagree. */
export function collectHydrationComplaints(page: Page): string[] {
  const complaints: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error" && message.type() !== "warning") return;
    if (
      /hydrat|did not match|Minified React error #(418|419|421|422|423|425)/i.test(message.text())
    ) {
      complaints.push(message.text());
    }
  });
  page.on("pageerror", (error) => complaints.push(String(error)));
  return complaints;
}

/**
 * Open each path as a document and read it as an entrance: the entrance tier, the locale's chain, no
 * raw key, no request for the rest. Every path MUST be drawn — a redirect or an error fails, so a lane
 * names only the entrances its server draws.
 */
export async function expectEntrancesDrawn(
  page: Page,
  locale: Locale,
  paths: readonly string[],
): Promise<void> {
  const complaints = collectHydrationComplaints(page);
  const rest = countRestRequests(page);
  for (const path of paths) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    expect(new URL(page.url()).pathname, path).toBe(new URL(path, "http://entrance").pathname);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute("data-i18n-tier", "entrance");
    await expect(page.locator("html")).toHaveAttribute(
      "data-i18n-resources",
      locale === "en" ? "en" : `${locale},en`,
    );
    await page.waitForLoadState("networkidle");
    expect(await rawKeys(page), path).toEqual([]);
  }
  expect(complaints).toEqual([]);
  expect(rest.count()).toBe(0);
}
