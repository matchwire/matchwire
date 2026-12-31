import { randomUUID } from "node:crypto";
import {
  expect,
  type Page,
  type PlaywrightTestOptions,
  type PlaywrightWorkerArgs,
  type PlaywrightWorkerOptions,
  test,
} from "@playwright/test";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { collectPageMetrics, pageOverflowPx } from "../helpers/reflow-geometry";
import { personByEmail, signIn, signInBoth, signInStaff } from "../helpers/session";
import { expectOpenedMenuFits } from "../helpers/typed-value-fold";

const CANDIDATE_HOME = "/";

test("mobile hamburger opens the flat drawer; Esc closes it and returns focus", async ({
  page,
}) => {
  await signIn(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/profile");
  await expectHydrated(page);
  await expect(page.getByTestId("shell-nav")).toBeHidden();
  const opener = page.getByTestId("shell-menu-open");
  await expect(opener).toBeVisible();
  await opener.click();
  const drawer = page.getByTestId("shell-drawer");
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute("aria-modal", "true");
  // The drawer surfaces the section children and never a Settings row —
  // the avatar menu owns the settings modal door. Same-href children collapse
  // into their parent rows, so each destination renders exactly once.
  await expect(drawer.locator('a[href="/conditions"]').first()).toBeVisible();
  await expect(drawer.locator('a[href="/calendar"]')).toBeVisible();
  await expect(drawer.locator('a[href="/privacy"]')).toBeVisible();
  await expect(drawer.locator('a[href="/settings"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(drawer).not.toBeVisible();
  await expect(opener).toBeFocused();
});

test("mobile drawer reaches the re-homed conditions, availability, and privacy pages", async ({
  page,
}) => {
  await signIn(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/profile");
  await expectHydrated(page);
  for (const [href, probe] of [
    ["/conditions", "conditions-panel"],
    ["/calendar", "availability-panel"],
    ["/privacy", "privacy-panel"],
  ] as const) {
    await page.getByTestId("shell-menu-open").click();
    const drawer = page.getByTestId("shell-drawer");
    await expect(drawer).toBeVisible();
    // The drawer omits children that repeat their parent's href.
    await drawer.locator(`a[href="${href}"]`).first().click();
    await expect(page).toHaveURL(new RegExp(`${href.replaceAll("/", "\\/")}$`));
    await expect(drawer).not.toBeVisible();
    await expect(page.getByTestId(probe)).toBeVisible();
  }
});

test("theme segment applies a direct pick immediately, keeps the menu open, and survives reload", async ({
  page,
}) => {
  await signIn(page);
  await expectHydrated(page);
  const html = page.locator("html");
  await expect(html).not.toHaveAttribute("data-theme");
  // The signed-in header carries no theme control: the entrance and public
  // faces' pill is not drawn here, and the segment lives only in the user
  // menu, so none of its options renders before the menu opens.
  await expect(page.getByTestId("theme-pill")).toHaveCount(0);
  await expect(page.getByTestId("shell-theme-option-auto")).toHaveCount(0);
  await page.getByTestId("shell-context-trigger").click();
  await expect(page.getByTestId("shell-theme-option-auto")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("shell-theme-option-light").click();
  await expect(html).toHaveAttribute("data-theme", "light");
  // Selecting a theme keeps the menu open for immediate reselection.
  await expect(page.getByTestId("shell-theme-option-light")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.reload();
  // SSR bakes the cookie-pinned theme into <html> before paint.
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-theme-option-dark").click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(18, 18, 42)", // §3 bg dark
  );
  await page.getByTestId("shell-theme-option-auto").click();
  await expect(html).not.toHaveAttribute("data-theme");
});

test.describe("classic scrollbars: opening a menu, the settings modal or the drawer keeps the body width", () => {
  // Headless Chromium hides scrollbars by default (`--hide-scrollbars`), so
  // the scrollbar gap is 0 and the shrink cannot be photographed — every
  // other e2e and every VRT baseline runs in that state. `launchOptions`
  // cannot change inside a describe (Playwright refuses: it would force a
  // new worker), so each test here launches its own browser without the
  // flag and measures under always-visible scrollbars. The project's launch
  // options and context settings carry over, including the English locale.
  async function withClassicScrollbars(
    fixtures: {
      playwright: PlaywrightWorkerArgs["playwright"];
      launchOptions: PlaywrightWorkerOptions["launchOptions"];
      contextOptions: PlaywrightTestOptions["contextOptions"];
    },
    run: (page: Page) => Promise<void>,
  ): Promise<void> {
    const browser = await fixtures.playwright.chromium.launch({
      ...fixtures.launchOptions,
      ignoreDefaultArgs: ["--hide-scrollbars"],
    });
    try {
      const context = await browser.newContext({ ...fixtures.contextOptions, locale: "en-US" });
      const page = await context.newPage();
      expect(await page.evaluate(() => navigator.language)).toBe("en-US");
      await run(page);
    } finally {
      await browser.close();
    }
  }

  /** Radix's scroll lock marks the body; the width must not move with it. */
  async function readBody(
    page: Page,
  ): Promise<{ width: number; locked: boolean; overflow: string }> {
    return page.evaluate(() => ({
      width: document.body.clientWidth,
      locked: document.body.hasAttribute("data-scroll-locked"),
      overflow: getComputedStyle(document.body).overflow,
    }));
  }

  /** The instrument check: a 0 gap means the flag stuck and nothing below can fail. */
  async function expectScrollbarGap(page: Page): Promise<void> {
    const gap = await page.evaluate(() => innerWidth - document.documentElement.clientWidth);
    expect(
      gap,
      "scrollbar gap must be > 0 or --hide-scrollbars is still in effect",
    ).toBeGreaterThan(0);
  }

  async function expectLockedAtSameWidth(page: Page, closedWidth: number, face: string) {
    const open = await readBody(page);
    expect(open.locked, `${face}: body must carry data-scroll-locked`).toBe(true);
    expect(open.overflow, `${face}: the lock must keep overflow hidden`).toBe("hidden");
    expect(open.width, `${face}: body.clientWidth must not change while open`).toBe(closedWidth);
  }

  test("the user menu and the settings modal open without shrinking the page", async ({
    playwright,
    launchOptions,
    contextOptions,
  }) => {
    await withClassicScrollbars({ playwright, launchOptions, contextOptions }, async (page) => {
      await signIn(page);
      await page.goto("/profile");
      await expectHydrated(page);
      await expectScrollbarGap(page);
      const closed = await readBody(page);
      expect(closed.locked).toBe(false);

      await page.getByTestId("shell-context-trigger").click();
      await expect(page.getByTestId("shell-theme-option-auto")).toBeVisible();
      await expectLockedAtSameWidth(page, closed.width, "user menu");

      await page.getByTestId("shell-settings").click();
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expectLockedAtSameWidth(page, closed.width, "settings modal");

      await page.keyboard.press("Escape");
      await expect(page.getByTestId("settings-modal")).toHaveCount(0);
      const reopened = await readBody(page);
      expect(reopened.locked).toBe(false);
      expect(reopened.width).toBe(closed.width);
    });
  });

  test("the mobile drawer opens without shrinking the page", async ({
    playwright,
    launchOptions,
    contextOptions,
  }) => {
    await withClassicScrollbars({ playwright, launchOptions, contextOptions }, async (page) => {
      await signIn(page);
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/profile");
      await expectHydrated(page);
      await expectScrollbarGap(page);
      const closed = await readBody(page);
      expect(closed.locked).toBe(false);

      await page.getByTestId("shell-menu-open").click();
      await expect(page.getByTestId("shell-drawer")).toBeVisible();
      await expectLockedAtSameWidth(page, closed.width, "drawer");

      await page.keyboard.press("Escape");
      await expect(page.getByTestId("shell-drawer")).not.toBeVisible();
      const reopened = await readBody(page);
      expect(reopened.locked).toBe(false);
      expect(reopened.width).toBe(closed.width);
    });
  });
});

test.describe("OS-dark device with an explicit light pin", () => {
  // The regression's original shape: an OS-dark device, Light picked by hand,
  // then a full document load — the SSR-baked attribute must survive
  // hydration (and any client tree regeneration) without falling back to the
  // OS scheme.
  test.use({ colorScheme: "dark" });

  test("a light pin survives a full load and hydration on another route", async ({ page }) => {
    await signIn(page);
    await expectHydrated(page);
    const html = page.locator("html");
    await page.getByTestId("shell-context-trigger").click();
    await page.getByTestId("shell-theme-option-light").click();
    await expect(html).toHaveAttribute("data-theme", "light");
    // A full document load (not a client transition) on a different route.
    await page.goto("/search");
    await expectHydrated(page);
    await expect(html).toHaveAttribute("data-theme", "light");
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
      "rgb(250, 250, 250)", // §3 bg light — the OS-dark scheme must not win
    );
  });
});

test("a short screen (667×375): the open menu stays inside the viewport and its keys reach every row by scrolling inside it (D-273)", async ({
  page,
}) => {
  await signIn(page);
  await page.setViewportSize({ width: 667, height: 375 });
  await page.goto("/profile");
  await expectHydrated(page);
  await page.getByTestId("shell-context-trigger").focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]') !== null);
  // Taller than the room under the trigger: the menu is capped at the
  // viewport's bottom edge and scrolls inside itself, the page behind it
  // being locked.
  const box = () =>
    menu.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return {
        bottom: rect.bottom,
        scrollable: el.scrollHeight > el.clientHeight,
        scrollTop: el.scrollTop,
        viewport: window.innerHeight,
      };
    });
  await page.getByTestId("shell-language-toggle").click();
  await expect(page.getByTestId("shell-locale-option-en")).toBeVisible();
  const opened = await box();
  // One pixel of slack: the bottom edge is a position Radix computes.
  expect(opened.bottom).toBeLessThanOrEqual(opened.viewport + 1);
  expect(opened.scrollable).toBe(true);
  // End moves the roving focus to the last row and the browser scrolls the
  // menu to it; Home goes back to the first.
  const signOut = page.getByTestId("shell-signout");
  await page.keyboard.press("End");
  await expect(signOut).toBeFocused();
  await expect(signOut).toBeInViewport({ ratio: 0.95 });
  expect((await box()).scrollTop).toBeGreaterThan(0);
  await page.keyboard.press("Home");
  await expect(page.getByTestId("shell-theme-option-auto")).toBeFocused();
  await expect(page.getByTestId("shell-theme-option-auto")).toBeInViewport({ ratio: 0.95 });
  // The scroll box adds no tab stop and no role of its own: the rows are
  // still the menu's eight items, and Escape still returns to the trigger.
  await expect(menu).toHaveCount(1);
  await expect(menu.getByRole("menuitem")).toHaveCount(8);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId("shell-context-trigger")).toBeFocused();
});

test("mobile 390px: the candidate menu expands languages inline and the pick survives reload", async ({
  page,
}) => {
  const candidate = await personByEmail(await signIn(page));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/profile");
  await expectHydrated(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  // Choose Japanese against the English browser preference, then restore English.
  // Reloading with a cookie alone would hide a missing write to this candidate.
  const chooseLanguage = async (locale: "ja" | "en") => {
    await page.getByTestId("shell-language-toggle").click();
    await page.getByTestId(`shell-locale-option-${locale}`).click();
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page).toHaveURL(/\/profile$/);
    const cookies = await page.context().cookies();
    expect(cookies.find((cookie) => cookie.name === "mw_locale")?.value).toBe(locale);
    const person = await withDb((client) =>
      client.query<{ locale: string }>("SELECT locale FROM persons WHERE id = $1", [candidate.id]),
    );
    expect(person.rows[0]?.locale).toBe(locale);
  };
  await page.getByTestId("shell-context-trigger").click();
  await expectOpenedMenuFits(page, ["account-menu-candidate"]);
  await chooseLanguage("ja");
  await page.reload();
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expectHydrated(page);
  await page.getByTestId("shell-context-trigger").click();
  await chooseLanguage("en");
});

test("both sessions: `/` is the candidate home, `/org` the staff home, and the menu switches realms", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signInBoth(page, `shell-both-${suffix}@example.com`, "Shell Both");
  await page.goto("/org");
  await expect(page.getByTestId("home-staff")).toHaveCount(1);
  await expect(page.getByTestId("shell-header")).toHaveCount(1);
  await expect(page.getByTestId("shell-context-trigger")).toHaveCount(1);
  await expect(page.getByTestId("home-candidate")).toHaveCount(0);
  await expect(
    page.getByTestId("shell-nav").locator('a[href="/org"][aria-current="page"]'),
  ).toBeVisible();
  // The bare `/` is the candidate home even beside the staff session.
  await page.goto("/");
  await expect(page).toHaveURL("/");
  await expect(page.getByTestId("home-candidate")).toBeVisible();
  await expect(page.getByTestId("home-staff")).toHaveCount(0);
  // Staff switches to the candidate realm in one action: the door names the
  // realm and the home loader drops the spelling (301) onto the bare `/`.
  await page.goto("/org");
  await expectHydrated(page);
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-switch-realm").click();
  await expect(page).toHaveURL("/");
  await expect(page.getByTestId("home-candidate")).toBeVisible();
  await expectHydrated(page);
  // Switching back passes through staff sign-in, where the live session resolves home.
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-switch-realm").click();
  await expect(page).toHaveURL("/org");
  await expect(page.getByTestId("home-staff")).toBeVisible();
});

test("both sessions: the candidate lockup and nav Home keep the realm; only the menu switches it", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signInBoth(page, `shell-pin-lockup-${suffix}@example.com`, "Shell Pin Lockup");
  // Every press starts on another page of its realm, so the click has somewhere to go.
  await page.goto("/profile");
  await expectHydrated(page);
  const header = page.getByTestId("shell-header");
  await header.getByRole("link", { name: "matchwire home" }).click();
  await expect(page).toHaveURL(CANDIDATE_HOME);
  await expect(page.getByTestId("home-candidate")).toBeVisible();
  await page.goto("/profile");
  await expectHydrated(page);
  const candidateHome = page.getByTestId("shell-nav").getByRole("link", { name: "Home" });
  await candidateHome.click();
  await expect(page).toHaveURL(CANDIDATE_HOME);
  await expect(page.getByTestId("home-candidate")).toBeVisible();
  await expect(page.getByTestId("home-staff")).toHaveCount(0);
  await expect(candidateHome).toHaveAttribute("aria-current", "page");
  // The explicit switch still switches: staff sign-in resolves the live session to `/org`.
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-switch-realm").click();
  await expect(page).toHaveURL("/org");
  await expect(page.getByTestId("home-staff")).toBeVisible();
  await page.goto("/jobs");
  await expectHydrated(page);
  const staffLockup = header.getByRole("link", { name: "matchwire home" });
  await expect(staffLockup).toHaveAttribute("href", "/org");
  const staffHome = page.getByTestId("shell-nav").getByRole("link", { name: "Home" });
  await expect(staffHome).toHaveAttribute("href", "/org");
  await staffLockup.click();
  await expect(page).toHaveURL("/org");
  await expect(page.getByTestId("home-staff")).toBeVisible();
  await page.goto("/jobs");
  await expectHydrated(page);
  await staffHome.click();
  await expect(page).toHaveURL("/org");
  await expect(page.getByTestId("home-staff")).toBeVisible();
});

test.describe("narrow phones: the header keeps its right cluster inside the 24px gutter", () => {
  /** The header's right cluster ends at the drawer trigger; §2 gutters are 24px. */
  const GUTTER = 24;
  const SYMBOL_SVG = 'svg[viewBox="0 0 48 48"]';
  const LOCKUP_SVG = 'svg[viewBox^="3.8 "]';

  async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
    expect(
      pageOverflowPx(await page.evaluate(collectPageMetrics)),
      `document must not scroll sideways at ${width}`,
    ).toBeLessThanOrEqual(0);
  }

  async function expectGutterKept(page: Page): Promise<void> {
    const { offsetWidth } = await page.evaluate(collectPageMetrics);
    const drawerTrigger = await page.getByTestId("shell-menu-open").boundingBox();
    if (drawerTrigger === null) throw new Error("drawer trigger must be laid out");
    // Measure the gutter from the visible right edge. The root's
    // offsetWidth excludes any space reserved for the scrollbar.
    expect(drawerTrigger.x + drawerTrigger.width).toBeLessThanOrEqual(offsetWidth - GUTTER);
  }

  test("320: staff /org, /org/members and the candidate home fit, with the symbol alone in the lockup", async ({
    page,
  }) => {
    const suffix = randomUUID().slice(0, 8);
    await signInBoth(page, `shell-narrow-${suffix}@example.com`, "Shell Narrow");
    await page.setViewportSize({ width: 320, height: 568 });
    for (const path of ["/org", "/org/members", CANDIDATE_HOME]) {
      await page.goto(path);
      await expectHydrated(page);
      await expectNoHorizontalOverflow(page, 320);
      await expectGutterKept(page);
      const brand = page.getByTestId("shell-header").getByRole("link", { name: "matchwire home" });
      await expect(brand.locator(SYMBOL_SVG)).toBeVisible();
      await expect(brand.locator(LOCKUP_SVG)).toBeHidden();
      // The hidden SVG is `display:none`, so it leaves the accessibility tree
      // and the link announces exactly one image.
      await expect(brand.getByRole("img", { name: "matchwire" })).toHaveCount(1);
    }
  });

  test("390: both realms keep the wordmark lockup and hide the symbol-only SVG", async ({
    page,
  }) => {
    const suffix = randomUUID().slice(0, 8);
    await signInBoth(page, `shell-390-${suffix}@example.com`, "Shell 390");
    for (const path of ["/org", CANDIDATE_HOME]) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(path);
      await expectHydrated(page);
      await expectNoHorizontalOverflow(page, 390);
      const brand = page.getByTestId("shell-header").getByRole("link", { name: "matchwire home" });
      await expect(brand.locator(LOCKUP_SVG)).toBeVisible();
      await expect(brand.locator(SYMBOL_SVG)).toBeHidden();
      await expect(brand.getByRole("img", { name: "matchwire" })).toHaveCount(1);
      // Here the scrollbar takes 15px of the 390px window, leaving the staff
      // header with less than its full gutter. Widen the window to measure
      // the gutter with 390px of visible space.
      await page.setViewportSize({ width: 405, height: 844 });
      expect((await page.evaluate(collectPageMetrics)).offsetWidth).toBe(390);
      await expectGutterKept(page);
    }
  });
});

test("staff-only: the bare `/` and an old `/?settings=` link are forwarded to `/org` with the query intact", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signInStaff(page, `shell-staff-root-${suffix}@example.com`, "Shell Staff Root");
  const bare = await page.request.get("/", { maxRedirects: 0 });
  expect(bare.status()).toBe(302);
  expect(bare.headers().location).toBe("/org");
  expect(bare.headers()["cache-control"]).toBe("private, no-store");
  await page.goto("/?settings=security");
  await expect(page).toHaveURL("/org?settings=security");
  await expect(page.getByTestId("home-staff")).toBeVisible();
  await expect(page.getByTestId("settings-modal")).toBeVisible();
});

test("candidate-only: the old `/?realm=candidate…` spelling is a permanent redirect to the bare `/…`", async ({
  page,
}) => {
  await signIn(page);
  const old = await page.request.get("/?realm=candidate&settings=data", { maxRedirects: 0 });
  expect(old.status()).toBe(301);
  expect(old.headers().location).toBe("/?settings=data");
  expect(old.headers()["cache-control"]).toBe("private, no-store");
  await page.goto("/?realm=candidate");
  await expect(page).toHaveURL("/");
  await expect(page.getByTestId("home-candidate")).toBeVisible();
});

test("the skip link is the first Tab stop and jumps to the content", async ({ page }) => {
  await signIn(page);
  await expectHydrated(page);
  await page.keyboard.press("Tab");
  const skipLink = page.getByTestId("shell-skip-link");
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toHaveText("Skip to content");
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("main-content");
});
