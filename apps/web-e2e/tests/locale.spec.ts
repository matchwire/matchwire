import { expect, test } from "@playwright/test";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

/**
 * Verify ADR-0099's locale resolution in a real browser. Each anonymous context isolates its locale cookie.
 */

test.describe("pilot locale switching on /signin", () => {
  test.use({ locale: "ja-JP" });

  test("ja default → switch to en → reload keeps en → back to ja", async ({ page }) => {
    await page.goto("/signin");
    // This suite pins Accept-Language to ja-JP, so the document resolves ja.
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await expect(page.getByTestId("signin-submit")).toHaveText("ログインする");
    await expect(page).toHaveTitle("ログイン — matchwire");

    // The entrance frame has its own hydration signal. Here the open menu
    // tells us that React handled the click, so retry before selecting English.
    await expect(async () => {
      await page.getByTestId("locale-switcher").click();
      await expect(page.getByTestId("locale-option-en")).toBeVisible({ timeout: 1500 });
    }).toPass();
    await page.getByTestId("locale-option-en").click();
    await expect(page.getByTestId("signin-submit")).toHaveText("Log in"); // copy-locale: en
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page).toHaveTitle("Log in — matchwire"); // copy-locale: en

    // The locale cookie keeps English selected across reloads despite the ja-JP browser language.
    await page.reload();
    await expect(page.getByTestId("signin-submit")).toHaveText("Log in"); // copy-locale: en
    await expect(page.locator("html")).toHaveAttribute("lang", "en");

    // Retry the menu after reload while waiting for hydration, then switch back to Japanese.
    await expect(async () => {
      await page.getByTestId("locale-switcher").click();
      await expect(page.getByTestId("locale-option-ja")).toBeVisible({ timeout: 1500 });
    }).toPass();
    await page.getByTestId("locale-option-ja").click();
    await expect(page.getByTestId("signin-submit")).toHaveText("ログインする");
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  });
});

test.describe("the press that opened the language menu on /signin", () => {
  test.use({ locale: "ja-JP" });

  test("holding Enter keeps Japanese and sends no change until a fresh press", async ({ page }) => {
    await page.goto("/signin");
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    // Retry the click until React opens the menu before testing keyboard input.
    await expect(async () => {
      await page.getByTestId("locale-switcher").click();
      await expect(page.getByTestId("locale-option-en")).toBeVisible({ timeout: 1500 });
    }).toPass();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("locale-option-en")).toHaveCount(0);

    let posts = 0;
    const countPost = (request: { method: () => string; url: () => string }) => {
      if (request.method() === "POST" && request.url().includes("/api/locale")) posts += 1;
    };
    page.on("request", countPost);
    await page.getByTestId("locale-switcher").focus();
    const until = Date.now() + 2400;
    await page.keyboard.down("Enter");
    while (Date.now() < until) {
      await page.waitForTimeout(30);
      await page.keyboard.down("Enter");
    }
    await page.keyboard.up("Enter");
    page.off("request", countPost);

    await expect(page.getByTestId("locale-option-en")).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await expect(page.getByTestId("signin-submit")).toHaveText("ログインする");
    expect(posts).toBe(0);

    // The key came up: the next Enter is a fresh press, and chooses the item.
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
  });
});

test.describe("pilot locale switching on /org/signin", () => {
  test.use({ locale: "ja-JP" });

  test("ja default → switch to en → reload keeps en → back to ja", async ({ page }) => {
    await page.goto("/org/signin");
    await expect(page.getByTestId("org-signin-continue")).toHaveText("続ける");
    await expect(page.getByText("採用チームのログイン").first()).toBeVisible();

    await expect(async () => {
      await page.getByTestId("locale-switcher").click();
      await expect(page.getByTestId("locale-option-en")).toBeVisible({ timeout: 1500 });
    }).toPass();
    await page.getByTestId("locale-option-en").click();
    await expect(page.getByTestId("org-signin-continue")).toHaveText("Continue"); // copy-locale: en
    await expect(page.getByText("Hiring-team log-in").first()).toBeVisible(); // copy-locale: en
    await expect(page).toHaveTitle("Hiring-team log-in — matchwire"); // copy-locale: en

    await page.reload();
    await expect(page.getByTestId("org-signin-continue")).toHaveText("Continue"); // copy-locale: en

    await expect(async () => {
      await page.getByTestId("locale-switcher").click();
      await expect(page.getByTestId("locale-option-ja")).toBeVisible({ timeout: 1500 });
    }).toPass();
    await page.getByTestId("locale-option-ja").click();
    await expect(page.getByTestId("org-signin-continue")).toHaveText("続ける");
  });
});

test.describe("Accept-Language resolves en without a cookie", () => {
  // A fresh context has no locale cookie, so en-US resolves to the English base locale.
  test.use({ locale: "en-US" });

  test("/signin renders in English", async ({ page }) => {
    await page.goto("/signin");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByTestId("signin-submit")).toHaveText("Log in");
    await expect(page).toHaveTitle("Log in — matchwire");
  });

  test("/org/signin renders in English", async ({ page }) => {
    await page.goto("/org/signin");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByTestId("org-signin-continue")).toHaveText("Continue");
  });
});

test.describe("marketing-site locale hint", () => {
  test.use({ locale: "en-US" });

  // One locale through the real redirect; the hint's reading for every
  // locale is the resolver's unit test.
  const [locale, submitCopy] = ["zh-Hant", "建立AI代理人"] as const;
  test(`candidate CTA keeps canonical ${locale} for one redirect`, async ({ page }) => {
    await page.goto(`/?realm=candidate&intent=register&locale=${locale}`);
    await expect(page).toHaveURL(`/signin?intent=register&locale=${locale}`);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.getByRole("button", { name: submitCopy, exact: true })).toBeVisible();
    expect((await page.context().cookies()).some((cookie) => cookie.name === "mw_locale")).toBe(
      false,
    );
  });
});

test.describe("Taiwan Traditional locale smoke", () => {
  test.use({ locale: "zh-TW" });

  test("zh-TW resolves to an independent zh-Hant selection and survives reload", async ({
    page,
  }) => {
    await page.goto("/signin");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant");
    await expect(page.locator("html")).toHaveAttribute("data-i18n-resources", "zh-Hant,en");

    // Retry the click until the menu opens so we can check the available locales.
    await expect(async () => {
      await page.getByTestId("locale-switcher").click();
      await expect(page.getByTestId("locale-option-en")).toBeVisible({ timeout: 1500 });
    }).toPass();
    for (const locale of ["en", "ja", "zh-Hans", "zh-Hant"]) {
      await expect(page.getByTestId(`locale-option-${locale}`)).toBeVisible();
    }
    await expect(page.getByTestId("locale-option-zh-Hant")).toHaveText(/繁體中文/);
    await expect(page.getByTestId("locale-option-fr")).toHaveCount(0);
    await expect(page.getByTestId("locale-option-es")).toHaveCount(0);

    await page.getByTestId("locale-option-zh-Hant").click();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant");
    await expect
      .poll(
        async () =>
          (await page.context().cookies()).find((cookie) => cookie.name === "mw_locale")?.value,
      )
      .toBe("zh-Hant");

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant");
    await expect(page.locator("html")).toHaveAttribute("data-i18n-resources", "zh-Hant,en");
    // Retry the menu after reload while waiting for hydration.
    await expect(async () => {
      await page.getByTestId("locale-switcher").click();
      await expect(page.getByTestId("locale-option-zh-Hant")).toBeVisible({ timeout: 1500 });
    }).toPass();
    await expect(page.getByTestId("locale-option-zh-Hant")).toHaveText(/繁體中文/);
  });
});
