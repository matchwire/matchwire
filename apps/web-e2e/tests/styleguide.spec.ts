import { expect, test } from "@playwright/test";
import { LOCALES, pinLocale, rawKeys } from "../helpers/entrance-catalog";
import {
  collectPageMetrics,
  pageOverflowPx,
  REFLOW_VIEWPORTS,
  TEXT_SPACING_CSS,
} from "../helpers/reflow-geometry";
import { SECTIONS } from "../helpers/styleguide-sections";
import { pressWideMargin } from "../helpers/wide-dialog";

// The styleguide is the shared verification surface: every
// primitive section renders console-error-free, and the page-local theme
// toggle drives [data-theme] so light-dark() tokens re-resolve in the
// subtree and — via the document root — in body-portaled overlay surfaces.
// Read-only and loader-free, so it rides the parallel chromium
// project. The section list is shared with the VRT lane:
// helpers/styleguide-sections.ts is the single source.

/** Interactions need React attached — wait for the route's hydration beacon. */
async function openHydrated(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/styleguide");
  await expect(page.getByTestId("sg-root")).toHaveAttribute("data-hydrated", "true");
}

test("/styleguide renders every section without console errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));

  const response = await page.goto("/styleguide");
  expect(response?.status()).toBe(200);
  for (const section of SECTIONS) {
    await expect(page.getByTestId(`sg-${section}`)).toBeVisible();
  }
  expect(errors).toEqual([]);
  await page.screenshot({ path: "artifacts/styleguide-light.png", fullPage: true });
});

test("Dialog opens on click and exposes aria-modal", async ({ page }) => {
  await openHydrated(page);
  await page.getByTestId("sg-dialog-trigger").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-modal", "true");
});

test("Toast fires and auto-dismisses", async ({ page }) => {
  await openHydrated(page);
  await page.getByTestId("sg-toast-success").click();
  const toast = page.getByTestId("toast");
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("Message sent");
  // duration=4000 — the toast removes itself without any user action.
  await expect(toast).toHaveCount(0, { timeout: 8000 });
});

/**
 * The toast layer (D-240): fired from inside an open modal layer, the toast
 * is the element under its own centre — above the layer's content and its
 * scrim — and its close dismisses it while the layer stays open (the viewport
 * is a DismissableLayer.Branch, so the press is not an outside press; the
 * toast root is a DismissableLayer.Root, so Radix itself answers the modal
 * `<body>` `pointer-events: none` with an inline `auto`). Sheet and SlideOver
 * covered the toast's rectangle at the same z before the toast layer existed;
 * the Dialog never reached the corner and its scrim sits below, so its test is
 * the pin that keeps the layer order rather than a repair.
 */
async function expectToastAboveLayer(
  page: import("@playwright/test").Page,
  layer: import("@playwright/test").Locator,
): Promise<void> {
  const toast = page.getByTestId("toast");
  await expect(toast).toBeVisible();
  await expect
    .poll(() =>
      toast.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return hit?.closest('[data-testid="toast"]') === element;
      }),
    )
    .toBe(true);
  await page.getByTestId("toast-close").click();
  await expect(toast).toHaveCount(0);
  await expect(layer).toBeVisible();
}

test("a toast fired inside the SlideOver sits above the panel and closes without closing it", async ({
  page,
}) => {
  await openHydrated(page);
  await page.getByTestId("sg-slide-over-trigger").click();
  const panel = page.getByTestId("sg-slide-over-content");
  await expect(panel).toBeVisible();
  await page.getByTestId("sg-slide-over-toast").click();
  await expectToastAboveLayer(page, panel);
});

test("a toast fired inside the Dialog sits above its scrim and closes without closing it", async ({
  page,
}) => {
  await openHydrated(page);
  await page.getByTestId("sg-dialog-trigger").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.getByTestId("sg-dialog-toast").click();
  await expectToastAboveLayer(page, dialog);
});

/**
 * The `wide` Dialog from `sm`: the margins around the card are the scrim's,
 * so a press there is a press outside and closes — the same close as
 * “× Close” and Escape. The card's own surface is inside, and so is a press
 * that began inside it.
 */
for (const width of [768, 1280]) {
  test(`the wide Dialog closes on a press in its left and top margins at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openHydrated(page);
    const trigger = page.getByTestId("sg-dialog-wide-trigger");
    const dialog = page.getByRole("dialog");
    for (const side of ["left", "top"] as const) {
      await trigger.click();
      await expect(dialog).toBeVisible();
      await pressWideMargin(page, dialog, side);
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
  });
}

test("a toast fired inside the wide Dialog sits above it and closes without closing it", async ({
  page,
}) => {
  await openHydrated(page);
  await page.getByTestId("sg-dialog-wide-trigger").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.getByTestId("sg-dialog-wide-toast").click();
  // From `sm` the toast's corner reaches past the card into the margin, where
  // a press now closes: the toast's own box must stay a press INSIDE.
  const toast = page.getByTestId("toast");
  await expect(toast).toBeVisible();
  const [toastBox, cardBox] = await Promise.all([
    toast.boundingBox(),
    dialog.locator("> div").boundingBox(),
  ]);
  expect((toastBox?.x ?? 0) + (toastBox?.width ?? 0)).toBeGreaterThan(
    (cardBox?.x ?? 0) + (cardBox?.width ?? 0),
  );
  await expectToastAboveLayer(page, dialog);
});

test("a toast fired inside the Sheet sits above the drawer and closes without closing it", async ({
  page,
}) => {
  await openHydrated(page);
  await page.getByTestId("sg-sheet-trigger").click();
  const sheet = page.getByTestId("sg-sheet-content");
  await expect(sheet).toBeVisible();
  await page.getByTestId("sg-sheet-toast").click();
  await expectToastAboveLayer(page, sheet);
});

test("Tabs switch content on click", async ({ page }) => {
  await openHydrated(page);
  await expect(page.getByTestId("sg-tab-content-interviewing")).toBeVisible();
  await page.getByTestId("sg-tab-accepted").click();
  await expect(page.getByTestId("sg-tab-content-accepted")).toBeVisible();
  await expect(page.getByTestId("sg-tab-content-interviewing")).not.toBeVisible();
});

/**
 * The toast viewport keeps 16px on both sides (D-280). The width it is placed
 * in is read from a `position: fixed; inset: 0` probe, so the numbers hold
 * with a classic scrollbar (this lane) and with an overlay one (a phone). The
 * box leaves a narrow screen to the LEFT, which creates no horizontal scroll —
 * no overflow reading sees it, only the box itself.
 */
const TOAST_GUTTER_PX = 16;
const TOAST_MAX_WIDTH_PX = 320;
const TOAST_BOX_TOLERANCE_PX = 0.5;
// 320: the box shrinks. 351: 320px still fits inside the screen but not with
// 16px on the left (the band the fixed width left uneven). 375: 320px fits.
const TOAST_WINDOW_WIDTHS = [320, 351, 375] as const;
const TOAST_TRIGGERS = ["sg-toast-default", "sg-toast-success", "sg-toast-error"] as const;

async function readToastBox(
  page: import("@playwright/test").Page,
  trigger: string,
): Promise<{ left: number; right: number; width: number; placement: number }> {
  await page.getByTestId(trigger).click();
  const toast = page.getByTestId("toast");
  await expect(toast).toBeVisible();
  // The entry has no enter motion today; should one arrive, read the box at rest.
  await toast.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  const box = await toast.evaluate((element) => {
    const probe = document.createElement("div");
    probe.style.cssText = "position: fixed; inset: 0; visibility: hidden; pointer-events: none";
    document.body.appendChild(probe);
    const placement = probe.getBoundingClientRect().width;
    probe.remove();
    const { left, right, width } = element.getBoundingClientRect();
    return { left, right, width, placement };
  });
  await page.getByTestId("toast-close").click();
  await expect(toast).toHaveCount(0);
  return box;
}

test("a toast is 320px wide at most and keeps 16px on both sides of a narrow screen (D-280)", async ({
  browser,
}) => {
  const context = await browser.newContext({
    locale: "en-US",
    hasTouch: true,
    viewport: { width: TOAST_WINDOW_WIDTHS[0], height: 812 },
  });
  const page = await context.newPage();
  try {
    await openHydrated(page);
    const placements: number[] = [];
    for (const width of TOAST_WINDOW_WIDTHS) {
      await page.setViewportSize({ width, height: 812 });
      for (const trigger of TOAST_TRIGGERS) {
        const box = await readToastBox(page, trigger);
        const at = `${trigger} at ${width}`;
        const expectedWidth = Math.min(TOAST_MAX_WIDTH_PX, box.placement - 2 * TOAST_GUTTER_PX);
        expect(Math.abs(box.width - expectedWidth), at).toBeLessThanOrEqual(TOAST_BOX_TOLERANCE_PX);
        expect(Math.abs(box.right - (box.placement - TOAST_GUTTER_PX)), at).toBeLessThanOrEqual(
          TOAST_BOX_TOLERANCE_PX,
        );
        expect(box.left, at).toBeGreaterThanOrEqual(TOAST_GUTTER_PX - TOAST_BOX_TOLERANCE_PX);
        if (trigger === TOAST_TRIGGERS[0]) placements.push(box.placement);
      }
    }
    // Both arms were walked, or the expectations above prove one arm only: the
    // narrowest width cannot hold 320 + 2 × 16, the widest can.
    const roomFor320 = TOAST_MAX_WIDTH_PX + 2 * TOAST_GUTTER_PX;
    expect(placements[0]).toBeLessThan(roomFor320);
    expect(placements.at(-1)).toBeGreaterThanOrEqual(roomFor320);
  } finally {
    await context.close();
  }
});

// Under a coarse pointer the shared Button face takes the 44 floor in height
// only (D-296): its width floor stays the browser's own — `auto` for a flex
// item, which is its longest word plus padding — so a row of buttons wraps the
// way it does under a mouse. Every other wearer keeps both axes: a field and a
// tab still carry `min-width: 44px`.
test("under a coarse pointer the Button face floors its height at 44 and leaves its width to its content", async ({
  browser,
}) => {
  const context = await browser.newContext({
    locale: "en-US",
    hasTouch: true,
    viewport: { width: 390, height: 812 },
  });
  const page = await context.newPage();
  try {
    await openHydrated(page);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const floors = (locator: import("@playwright/test").Locator) =>
      locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return { minWidth: style.minWidth, minHeight: style.minHeight };
      });
    const button = await floors(page.getByTestId("sg-dialog-trigger"));
    expect(button.minHeight).toBe("44px");
    // `auto` inside a flex or grid row, its computed `0px` anywhere else.
    expect(["auto", "0px"]).toContain(button.minWidth);
    for (const wearer of [
      page.getByPlaceholder("Search by keyword"),
      page.getByTestId("sg-tab-applied"),
    ]) {
      expect(await floors(wearer)).toEqual({ minWidth: "44px", minHeight: "44px" });
    }
  } finally {
    await context.close();
  }
});

// A pager item never wraps its label or shrinks (D-155): at a width the row
// does not fit, whole items fall to the next row. The button-mode demo has 8
// pages, so page 4 draws the widest shape — Previous 1 … 3 4 5 … 8 Next — and the
// two widths are the phone the issue measured (390 with a classic 15px
// scrollbar) and the narrower 375.
const NARROW_WIDTHS = [375, 390] as const;
const WIDEST_SHAPE_PAGE = 4;
const BOX_TOLERANCE_PX = 0.5;

for (const width of NARROW_WIDTHS) {
  for (const locale of LOCALES) {
    test(`Pagination keeps Previous and Next on one line at ${width}px in ${locale}`, async ({
      page,
      context,
      baseURL,
    }) => {
      // Pin mw_locale before navigation so the server renders this locale despite en-US.
      await pinLocale(context, baseURL as string, locale);
      await page.setViewportSize({ width, height: 844 });
      await openHydrated(page);
      const nav = page.getByTestId("sg-pagination").getByRole("navigation").first();
      const next = nav.locator("button").last();
      for (let turn = 1; turn < WIDEST_SHAPE_PAGE; turn += 1) await next.click();
      await expect(nav.locator('[aria-current="page"]')).toHaveText(String(WIDEST_SHAPE_PAGE));
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const boxes = await nav.evaluate((element) => {
        const rect = (target: Element) => {
          const { left, right, top, bottom, height } = target.getBoundingClientRect();
          return { left, right, top, bottom, height };
        };
        return {
          nav: rect(element),
          parent: rect(element.parentElement as Element),
          items: [...element.querySelectorAll("a, button")].map((item) => ({
            label: item.textContent ?? "",
            ...rect(item),
          })),
        };
      });
      expect(boxes.items).toHaveLength(7);
      const numberHeight = boxes.items[1]?.height ?? 0;
      for (const item of boxes.items) {
        // One line each: every item is as tall as a number item.
        expect(Math.abs(item.height - numberHeight), item.label).toBeLessThanOrEqual(
          BOX_TOLERANCE_PX,
        );
        // Inside the nav: this per-item check is what catches an overflow. The
        // nav is block-level, so its own right edge is its parent's whatever
        // the items do — the last line only pins that frame.
        expect(item.left, item.label).toBeGreaterThanOrEqual(boxes.nav.left - BOX_TOLERANCE_PX);
        expect(item.right, item.label).toBeLessThanOrEqual(boxes.nav.right + BOX_TOLERANCE_PX);
      }
      expect(boxes.nav.right).toBeLessThanOrEqual(boxes.parent.right + BOX_TOLERANCE_PX);
    });
  }
}

// The reflow lane does not open the style guide, so this test holds the page
// to the lane's 320px reading: the document stays inside its scrollport, with
// the default spacing and under the WCAG 1.4.12 text spacing. English draws the
// longest single-line chip; Japanese draws the other script the catalog shows.
const FIT_LOCALES = ["en", "ja"] as const;
const FIT_VIEWPORT = REFLOW_VIEWPORTS[0];

for (const locale of FIT_LOCALES) {
  test(`the style guide fits ${FIT_VIEWPORT.width}px in ${locale}, with and without the text spacing`, async ({
    page,
    context,
    baseURL,
  }) => {
    // Pin mw_locale before navigation so the server renders this locale despite en-US.
    await pinLocale(context, baseURL as string, locale);
    await page.setViewportSize(FIT_VIEWPORT);
    await openHydrated(page);
    const readOverflow = async (): Promise<number> => {
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      return pageOverflowPx(await page.evaluate(collectPageMetrics));
    };
    expect(await readOverflow(), "default spacing").toBeLessThanOrEqual(1);
    await page.addStyleTag({ content: TEXT_SPACING_CSS });
    expect(await readOverflow(), "text spacing").toBeLessThanOrEqual(1);
  });
}

test("SlideOver closes on Esc and on its labelled Close button, returning focus to the trigger each time", async ({
  page,
}) => {
  await openHydrated(page);
  const trigger = page.getByTestId("sg-slide-over-trigger");
  await trigger.click();
  const panel = page.getByTestId("sg-slide-over-content");
  await expect(panel).toBeVisible();
  await expect(panel).toHaveRole("dialog");
  await expect(panel).toHaveAttribute("aria-modal", "true");
  await expect(page.getByTestId("sg-slide-over-header")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(panel).toBeVisible();
  const close = page.getByTestId("slide-over-close");
  await expect(close).toHaveText("Close");
  // The header carries no icon-only control: every button has a text label.
  const header = page.getByTestId("sg-slide-over-header");
  for (const button of await header.getByRole("button").all()) {
    expect((await button.innerText()).trim()).not.toBe("");
  }
  await close.click();
  await expect(panel).not.toBeVisible();
  await expect(trigger).toBeFocused();
});

test("Disclosure really hides its closed content", async ({ page }) => {
  await openHydrated(page);
  const trigger = page.getByTestId("sg-disclosure-trigger");
  const content = page.getByTestId("sg-disclosure-content");
  await expect(content).not.toBeVisible();
  await trigger.click();
  await expect(content).toBeVisible();
  await trigger.click();
  await expect(content).not.toBeVisible();
});

test("the theme toggle pins the subtree color scheme", async ({ page }) => {
  await openHydrated(page);
  const root = page.getByTestId("sg-root");
  const html = page.locator("html");
  await expect(root).not.toHaveAttribute("data-theme");
  await expect(html).not.toHaveAttribute("data-theme");

  await page.getByTestId("sg-theme-dark").click();
  await expect(root).toHaveAttribute("data-theme", "dark");
  // Portal surfaces mount on <body>, outside sg-root, so the pin must also
  // reach the document root for an open overlay to resolve dark.
  await expect(html).toHaveAttribute("data-theme", "dark");
  expect(await root.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    "rgb(18, 18, 42)", // §3 bg dark
  );
  await page.getByTestId("sg-dialog-trigger").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    "rgb(25, 25, 56)", // §3 surface dark
  );
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await page.screenshot({ path: "artifacts/styleguide-dark.png", fullPage: true });

  await page.getByTestId("sg-theme-light").click();
  await expect(root).toHaveAttribute("data-theme", "light");
  await expect(html).toHaveAttribute("data-theme", "light");
  expect(await root.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    "rgb(250, 250, 250)", // §3 bg light
  );

  await page.getByTestId("sg-theme-auto").click();
  await expect(root).not.toHaveAttribute("data-theme");
  await expect(html).not.toHaveAttribute("data-theme");
});

/**
 * A hand that keeps the focus while unavailable is dimmed to 50% with its
 * ring, so its ring is drawn in fg — halved, a wire ring falls to about 2:1
 * against the surface, fg stays above 3:1 (D-400). The pressable neighbour
 * keeps the wire ring. The ring colour eases over the hand's transition, so
 * it is read once the element's own animations have finished.
 */
test("the held hand draws its keyboard ring in fg, the pressable one in wire, light and dark", async ({
  page,
}) => {
  await openHydrated(page);
  const section = page.getByTestId("sg-busy");
  const pressable = section.getByRole("button", { name: "Rewriting" });
  const held = section.getByRole("button", { name: "Saving" });
  await expect(held).toHaveAttribute("aria-disabled", "true");

  const ringColor = (hand: import("@playwright/test").Locator) =>
    hand.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
      return {
        focusVisible: element.matches(":focus-visible"),
        color: getComputedStyle(element).outlineColor,
      };
    });

  for (const [theme, fg, wire] of [
    ["light", "rgb(26, 26, 46)", "rgb(74, 108, 247)"], // §3 fg / wire light
    ["dark", "rgb(236, 236, 244)", "rgb(139, 160, 255)"], // §3 fg / wire dark
  ] as const) {
    await page.getByTestId(`sg-theme-${theme}`).click();
    await expect(page.getByTestId("sg-root")).toHaveAttribute("data-theme", theme);
    // Reach the pair by keyboard, so the ring is the :focus-visible one.
    await pressable.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(pressable).toBeFocused();
    expect(await ringColor(pressable)).toEqual({ focusVisible: true, color: wire });
    await page.keyboard.press("Tab");
    await expect(held).toBeFocused();
    expect(await ringColor(held)).toEqual({ focusVisible: true, color: fg });
  }
});

const guideCopy = {
  en: [
    "Style guide — matchwire",
    "Page background",
    "Dark",
    "128 candidates match",
    "Location: Tokyo",
  ],
  ja: ["スタイルガイド — matchwire", "ページ地", "ダーク", "128名が該当", "勤務地: 東京"],
  "zh-Hans": ["样式指南 — matchwire", "页面背景", "深色", "128名候选人符合条件", "工作地点：东京"],
  "zh-Hant": ["樣式指南 — matchwire", "頁面背景", "深色", "128位候選人符合條件", "工作地點：東京"],
} as const;

for (const locale of LOCALES) {
  test(`Style guide labels and live count follow ${locale}`, async ({ context, baseURL, page }) => {
    // Pin mw_locale before navigation so the server renders this locale despite en-US.
    await pinLocale(context, baseURL as string, locale);
    await openHydrated(page);
    const [title, swatch, dark, announcement, location] = guideCopy[locale];
    await expect(page).toHaveTitle(title);
    await expect(page.locator("head > title")).toHaveCount(1);
    await expect(page.getByTestId("sg-tokens").getByText(swatch, { exact: true })).toBeVisible();
    await expect(page.getByTestId("sg-theme-dark")).toHaveAccessibleName(dark);
    const pill = page.getByTestId("sg-filter-pill").getByText(location);
    await expect(pill).toBeVisible();
    await pill.getByRole("button").click();
    await expect(pill).toHaveCount(0);
    await page.getByTestId("sg-live-count-toggle").check();
    await expect(page.getByTestId("sg-live-count-pill").locator('[aria-live="polite"]')).toHaveText(
      announcement,
    );
    expect(await rawKeys(page)).toEqual([]);
  });
}
