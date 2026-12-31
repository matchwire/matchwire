import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import { pinLocale } from "../../helpers/entrance-catalog";
import { handedLengthsSettled } from "../../helpers/handed-lengths";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
  type VrtStableScanTargetId,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * The two bars of the onboarding pages — the shell's bar while it draws the
 * steps, and the bar at the page's foot with its one way on — read on the
 * stable faces that wear them: the candidate's `/profile`, `/conditions` and
 * `/ready` in onboarding, and `/org/ready` as a member past onboarding opens
 * it again. A picture holds no rule about height, so this spec reads boxes.
 *
 * On a viewport lower than 30rem (D-367) — a phone on its side (844×390) and
 * a window zoomed to 400% (320×256, 320×180) with touch, 320×256 with a
 * mouse, in ja and en — neither bar is pinned: halfway down the page no band
 * stands on the top or the bottom edge, at the end of the page the foot
 * bar's note and button are whole on screen with nothing drawn over them,
 * and back at the top the steps and the account menu are on screen. On
 * `/conditions` every control Tab reaches from the top, and Shift+Tab from
 * the end, is whole on screen when the focus lands on it. On `/ready`, with
 * the finishing send cut off in the browser and the button pressed from the
 * keyboard at the end of the page, the notice and the pressed button are
 * both whole on screen and the focus is still on the button. The member past
 * onboarding keeps the ordinary shell bar pinned on a low viewport and loses
 * only the foot bar's pin.
 *
 * The ordinary shell bar gives up its pin on a viewport lower than 15.5rem
 * (D-384) — 320×180 and 320×247 — and keeps it at 320×248, exactly 15.5rem,
 * and at 320×256: read on the candidate's home, the new job and `/org/ready`
 * past onboarding, in ja and en, with touch and a mouse. At 320×180 the new
 * job is walked both ways with every stop whole on screen, the bar's own
 * controls among them; the skip link and a jump to a section land one step
 * of air under the top edge; `/org/ready` with its send cut off shows the
 * notice and the pressed button whole; and a field keeps the focus and what
 * was typed while the height crosses the boundary both ways.
 *
 * On a viewport at least 30rem high both bars are pinned: at 320×480, exactly
 * 30rem and too low for any of these pages, and at 390×844 with touch and
 * 1280×720 with a mouse wherever the page is longer than the screen.
 * A field that holds the focus and typed text keeps both when the phone is
 * turned from upright to its side.
 *
 * A band is read from the drawn page and not from a class name: a box the
 * browser holds with `position: sticky` or `fixed`, as wide as the page,
 * touching the top or the bottom edge of the viewport, that answers a press
 * (D-279's band). Only `mobile-light` runs it — a box does not change with
 * the theme, and the sizes are the spec's own. The first-run admin's
 * `/company` and `/org/ready` wear the same two bars and are not opened
 * here: the seed has no admin before onboarding.
 */
const ONBOARDING_FACES = [
  "onboarding-material-profile",
  "onboarding-conditions",
  "onboarding-ready",
] as const satisfies readonly VrtStableScanTargetId[];
const FOOT_BARS = {
  "onboarding-material-profile": "onboarding-profile-footer",
  "onboarding-conditions": "onboarding-conditions-footer",
  "onboarding-ready": "onboarding-ready-footer",
} as const;

const UPRIGHT = { width: 390, height: 844 } as const;
const WINDOW = { width: 1280, height: 720 } as const;
const ON_ITS_SIDE = { width: 844, height: 390 } as const;
const ZOOMED = { width: 320, height: 256 } as const;
const ZOOMED_LOW = { width: 320, height: 180 } as const;
const LOW_TOUCH = [ON_ITS_SIDE, ZOOMED, ZOOMED_LOW] as const;
/** The lowest viewport that pins the ordinary shell bar (15.5rem), and one pixel under it. */
const SHELL_BAR_PINNED_FROM = { width: 320, height: 248 } as const;
const SHELL_BAR_UNPINNED_UNDER = { width: 320, height: 247 } as const;
const LOCALES = ["ja", "en"] as const;
/** Sub-pixel slack for a box read against the viewport's edge. */
const EDGE_SLACK_PX = 0.5;

type Size = { readonly width: number; readonly height: number };

async function openContext(
  browser: Browser,
  target: VrtStableScanTargetId,
  locale: (typeof LOCALES)[number],
  touch: boolean,
): Promise<BrowserContext> {
  const context = await browser.newContext({
    ...vrtProjectUse({
      viewport: touch ? "mobile" : "desktop",
      theme: "light",
    }),
    viewport: touch ? UPRIGHT : WINDOW,
    hasTouch: touch,
    storageState: VRT_STABLE_REALMS[stableScanTarget(target).realm].storageState as string,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  if (locale !== "ja") {
    await pinLocale(context, `http://localhost:${E2E_PORT}`, locale);
  }
  return context;
}

async function resize(page: Page, size: Size): Promise<void> {
  await page.setViewportSize(size);
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(size.height);
}

async function scrollTo(page: Page, where: "top" | "middle" | "end"): Promise<void> {
  await page.evaluate((to) => {
    const room = document.documentElement.scrollHeight - window.innerHeight;
    window.scrollTo(0, to === "top" ? 0 : to === "middle" ? Math.round(room / 2) : room);
  }, where);
}

interface Bands {
  /** `data-testid` (or the tag) of each band on the top edge, and on the bottom edge. */
  top: string[];
  bottom: string[];
  /** How far the page can scroll. */
  room: number;
}

function readBands(page: Page): Promise<Bands> {
  return page.evaluate(() => {
    // The scrollport: the root keeps a stable scrollbar gutter, so its own
    // width is what "as wide as the page" is read against.
    const viewportHeight = document.documentElement.clientHeight;
    const pageWidth = document.documentElement.offsetWidth;
    const bands: { top: string[]; bottom: string[] } = { top: [], bottom: [] };
    for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
      const style = getComputedStyle(element);
      if (style.position !== "sticky" && style.position !== "fixed") continue;
      if (style.pointerEvents === "none" || style.visibility === "hidden") continue;
      const rect = element.getBoundingClientRect();
      if (rect.height < 1 || rect.left > 1 || rect.right < pageWidth - 1) continue;
      const name = element.getAttribute("data-testid") ?? element.tagName.toLowerCase();
      if (Math.abs(rect.top) <= 1) bands.top.push(name);
      else if (Math.abs(rect.bottom - viewportHeight) <= 1) bands.bottom.push(name);
    }
    return {
      ...bands,
      room: document.documentElement.scrollHeight - viewportHeight,
    };
  });
}

/** Of the elements the selectors name, those not whole on screen or drawn over. */
function hiddenOrCovered(page: Page, selectors: readonly string[]): Promise<string[]> {
  return page.evaluate(
    ({ list, slack }) => {
      const out: string[] = [];
      for (const selector of list) {
        const elements = [...document.querySelectorAll<HTMLElement>(selector)].filter(
          (element) => element.getClientRects().length > 0,
        );
        if (elements.length === 0) out.push(`${selector}: not drawn`);
        for (const element of elements) {
          const rect = element.getBoundingClientRect();
          if (rect.top < -slack || rect.bottom > window.innerHeight + slack) {
            out.push(`${selector}: ${rect.top.toFixed(1)}–${rect.bottom.toFixed(1)}`);
            continue;
          }
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          if (hit === null || !(element.contains(hit) || hit.contains(element))) {
            out.push(`${selector}: covered`);
          }
        }
      }
      return out;
    },
    { list: selectors, slack: EDGE_SLACK_PX },
  );
}

/**
 * Walk the page with the keyboard from one end to the other and name every
 * control that was not whole on screen, or was under a band, when the focus
 * landed on it (a control taller than the screen: its top edge on screen).
 */
async function walkWithKeyboard(page: Page, direction: "forward" | "backward"): Promise<string[]> {
  const mark = `data-page-bars-${direction}`;
  await page.evaluate((back) => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    const room = document.documentElement.scrollHeight - window.innerHeight;
    window.scrollTo(0, back ? room : 0);
  }, direction === "backward");
  const off: string[] = [];
  let walked = 0;
  for (let step = 0; step < 200; step += 1) {
    await page.keyboard.press(direction === "forward" ? "Tab" : "Shift+Tab");
    const read = await page.evaluate(
      ({ markName, slack }) => {
        const element = document.activeElement as HTMLElement | null;
        if (element === null || element === document.body) return "end" as const;
        if (element.hasAttribute(markName)) return "end" as const;
        element.setAttribute(markName, "");
        const rect = element.getBoundingClientRect();
        const viewportHeight = document.documentElement.clientHeight;
        const pageWidth = document.documentElement.offsetWidth;
        const onScreen =
          rect.height > viewportHeight
            ? rect.top >= -slack && rect.top < viewportHeight
            : rect.top >= -slack && rect.bottom <= viewportHeight + slack;
        // Under a band (`readBands`' rule) the control is on screen and not seen.
        let under = 0;
        for (const band of document.body.querySelectorAll<HTMLElement>("*")) {
          const style = getComputedStyle(band);
          if (style.position !== "sticky" && style.position !== "fixed") continue;
          if (style.pointerEvents === "none" || style.visibility === "hidden") continue;
          if (band.contains(element)) continue;
          const box = band.getBoundingClientRect();
          if (box.height < 1 || box.left > 1 || box.right < pageWidth - 1) continue;
          if (Math.abs(box.top) > 1 && Math.abs(box.bottom - viewportHeight) > 1) continue;
          under = Math.max(under, Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top));
        }
        const name = element.getAttribute("data-testid") ?? element.tagName.toLowerCase();
        return {
          name,
          whole: onScreen && under <= slack,
          at: `${rect.top.toFixed(1)}–${rect.bottom.toFixed(1)}, ${Math.max(0, under).toFixed(1)} under a band`,
        };
      },
      { markName: mark, slack: EDGE_SLACK_PX },
    );
    if (read === "end") break;
    walked += 1;
    if (!read.whole) off.push(`${read.name} ${read.at}`);
  }
  // The walk met the page: the conditions form alone has more than ten stops.
  expect(walked).toBeGreaterThan(10);
  return off;
}

const skipOtherProjects = (name: string) =>
  themeForProject(name) !== "light" || viewportForProject(name) !== "mobile";

for (const face of ONBOARDING_FACES) {
  for (const locale of LOCALES) {
    for (const touch of [true, false]) {
      test(`${face} @${locale} ${touch ? "touch" : "mouse"}: no bar is pinned on a low viewport`, async ({
        browser,
      }, info) => {
        test.skip(skipOtherProjects(info.project.name), "mobile-light only");
        const context = await openContext(browser, face, locale, touch);
        const page = await context.newPage();
        try {
          await openStableTarget(page, "light", stableScanTarget(face));
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          const footBar = `[data-testid="${FOOT_BARS[face]}"]`;
          for (const size of touch ? LOW_TOUCH : [ZOOMED]) {
            await resize(page, size);
            await scrollTo(page, "middle");
            const middle = await readBands(page);
            expect(middle.room, "the page is longer than the screen").toBeGreaterThan(0);
            expect({ top: middle.top, bottom: middle.bottom }).toEqual({
              top: [],
              bottom: [],
            });
            await scrollTo(page, "end");
            // `/ready`'s bar carries the button alone, no note (D-108).
            expect(
              await hiddenOrCovered(page, [`${footBar} :is(a, button)`, `${footBar} > span`]),
            ).toEqual(face === "onboarding-ready" ? [`${footBar} > span: not drawn`] : []);
            await scrollTo(page, "top");
            expect(
              await hiddenOrCovered(page, [
                '[data-testid="shell-steps"]',
                '[data-testid="shell-context-trigger"]',
              ]),
            ).toEqual([]);
          }
          // A viewport exactly 30rem high, too low for any of these pages: both bars are pinned.
          await resize(page, { width: 320, height: 480 });
          await scrollTo(page, "middle");
          const atBoundary = await readBands(page);
          expect(atBoundary.room).toBeGreaterThan(0);
          expect({ top: atBoundary.top, bottom: atBoundary.bottom }).toEqual({
            top: ["shell-header"],
            bottom: [FOOT_BARS[face]],
          });
          // The project's own tall sizes, where the page is longer than the screen.
          await resize(page, touch ? UPRIGHT : WINDOW);
          await scrollTo(page, "middle");
          const tall = await readBands(page);
          if (tall.room > 0) {
            expect({ top: tall.top, bottom: tall.bottom }).toEqual({
              top: ["shell-header"],
              bottom: [FOOT_BARS[face]],
            });
          }
        } finally {
          await context.close();
        }
      });
    }
  }
}

for (const [size, touch] of [
  [ZOOMED_LOW, false],
  [ON_ITS_SIDE, true],
] as const) {
  test(`onboarding-conditions ${size.width}×${size.height}: what the keyboard reaches is on screen`, async ({
    browser,
  }, info) => {
    test.skip(skipOtherProjects(info.project.name), "mobile-light only");
    test.slow();
    const context = await openContext(browser, "onboarding-conditions", "ja", touch);
    const page = await context.newPage();
    try {
      await openStableTarget(page, "light", stableScanTarget("onboarding-conditions"));
      await resize(page, size);
      expect(await walkWithKeyboard(page, "forward")).toEqual([]);
      expect(await walkWithKeyboard(page, "backward")).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

for (const size of [ZOOMED_LOW, ON_ITS_SIDE] as const) {
  test(`onboarding-ready ${size.width}×${size.height}: a cut-off finish shows its notice and the pressed button`, async ({
    browser,
  }, info) => {
    test.skip(skipOtherProjects(info.project.name), "mobile-light only");
    const context = await openContext(browser, "onboarding-ready", "ja", true);
    const page = await context.newPage();
    try {
      await page.route(
        (url) => url.pathname.endsWith(".data"),
        async (route) => {
          if (route.request().method() === "GET") await route.continue();
          else await route.abort("failed");
        },
      );
      await openStableTarget(page, "light", stableScanTarget("onboarding-ready"));
      await resize(page, size);
      await scrollTo(page, "end");
      const button = page.getByTestId("onboarding-ready-home");
      await button.focus();
      await page.keyboard.press("Enter");
      const footBar = '[data-testid="onboarding-ready-footer"]';
      await expect(page.locator(`${footBar} [role="alert"]`)).toBeVisible();
      await expect(button).toBeEnabled();
      expect(
        await hiddenOrCovered(page, [
          `${footBar} [role="alert"]`,
          '[data-testid="onboarding-ready-home"]',
        ]),
      ).toEqual([]);
      await expect(button).toBeFocused();
    } finally {
      await context.close();
    }
  });
}

test("staff-org-ready past onboarding: a low viewport unpins the foot bar and keeps the shell bar", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  const context = await openContext(browser, "staff-org-ready", "ja", true);
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("staff-org-ready"));
    await resize(page, ZOOMED);
    await scrollTo(page, "middle");
    const low = await readBands(page);
    expect(low.room).toBeGreaterThan(0);
    expect({ top: low.top, bottom: low.bottom }).toEqual({
      top: ["shell-header"],
      bottom: [],
    });
    // Still too low for the page, and 30rem high: both are pinned.
    await resize(page, { width: 320, height: 480 });
    await scrollTo(page, "middle");
    const tall = await readBands(page);
    expect(tall.room).toBeGreaterThan(0);
    expect({ top: tall.top, bottom: tall.bottom }).toEqual({
      top: ["shell-header"],
      bottom: ["org-ready-footer"],
    });
  } finally {
    await context.close();
  }
});

const ORDINARY_FACES = [
  "candidate-home",
  "staff-jobs-new",
  "staff-org-ready",
] as const satisfies readonly VrtStableScanTargetId[];

for (const face of ORDINARY_FACES) {
  for (const locale of LOCALES) {
    for (const touch of [true, false]) {
      test(`${face} @${locale} ${touch ? "touch" : "mouse"}: the ordinary shell bar is pinned from 15.5rem up and scrolls with the page under it`, async ({
        browser,
      }, info) => {
        test.skip(skipOtherProjects(info.project.name), "mobile-light only");
        const context = await openContext(browser, face, locale, touch);
        const page = await context.newPage();
        try {
          await openStableTarget(page, "light", stableScanTarget(face));
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          for (const size of [ZOOMED_LOW, SHELL_BAR_UNPINNED_UNDER]) {
            await resize(page, size);
            await scrollTo(page, "middle");
            const middle = await readBands(page);
            expect(middle.room, "the page is longer than the screen").toBeGreaterThan(0);
            expect(middle.top, `${size.height}px high`).toEqual([]);
            await scrollTo(page, "top");
            expect(
              await hiddenOrCovered(page, [
                '[data-testid="shell-header"] > div > a',
                '[data-testid="shell-context-trigger"]',
                '[data-testid="shell-menu-open"]',
              ]),
              `${size.height}px high`,
            ).toEqual([]);
          }
          for (const size of [SHELL_BAR_PINNED_FROM, ZOOMED]) {
            await resize(page, size);
            await scrollTo(page, "middle");
            const middle = await readBands(page);
            expect(middle.room).toBeGreaterThan(0);
            expect(middle.top, `${size.height}px high`).toEqual(["shell-header"]);
          }
        } finally {
          await context.close();
        }
      });

      if (face !== "staff-org-ready") continue;
      test(`staff-org-ready @${locale} ${touch ? "touch" : "mouse"} 320×180: a cut-off send shows its notice and the pressed button`, async ({
        browser,
      }, info) => {
        test.skip(skipOtherProjects(info.project.name), "mobile-light only");
        const context = await openContext(browser, face, locale, touch);
        const page = await context.newPage();
        try {
          await page.route(
            (url) => url.pathname.endsWith(".data"),
            async (route) => {
              if (route.request().method() === "GET") await route.continue();
              else await route.abort("failed");
            },
          );
          await openStableTarget(page, "light", stableScanTarget(face));
          await resize(page, ZOOMED_LOW);
          await scrollTo(page, "end");
          const footBar = '[data-testid="org-ready-footer"]';
          const button = page.locator(`${footBar} button`);
          await button.focus();
          await page.keyboard.press("Enter");
          await expect(page.locator(`${footBar} [role="alert"]`)).toBeVisible();
          await expect(button).toBeEnabled();
          expect(
            await hiddenOrCovered(page, [`${footBar} [role="alert"]`, `${footBar} button`]),
          ).toEqual([]);
          // Whole on screen is not yet whole in view: no edge of the notice
          // is behind a band either (pinned, the shell bar took its top).
          const clear = await readClearRoom(page);
          const notice = await page.locator(`${footBar} [role="alert"]`).boundingBox();
          expect(notice?.y).toBeGreaterThanOrEqual(clear.top - EDGE_SLACK_PX);
          expect((notice?.y ?? 0) + (notice?.height ?? 0)).toBeLessThanOrEqual(
            clear.bottom + EDGE_SLACK_PX,
          );
          await expect(button).toBeFocused();
        } finally {
          await context.close();
        }
      });
    }
  }
}

test("staff-jobs-new: a field keeps the focus and what was typed while the height crosses 15.5rem", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  const context = await openContext(browser, "staff-jobs-new", "ja", false);
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("staff-jobs-new"));
    await resize(page, ZOOMED);
    const field = page.locator('main :is(input:not([type]), input[type="text"])').first();
    await field.fill("crossed");
    await expect(field).toBeFocused();
    for (const [size, pinned] of [
      [ZOOMED_LOW, false],
      [ZOOMED, true],
    ] as const) {
      await resize(page, size);
      await expect(field).toBeFocused();
      await expect(field).toHaveValue("crossed");
      await scrollTo(page, "middle");
      expect((await readBands(page)).top).toEqual(pinned ? ["shell-header"] : []);
    }
  } finally {
    await context.close();
  }
});

test("onboarding-conditions: turning the phone keeps the focus and what was typed", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  const context = await openContext(browser, "onboarding-conditions", "ja", true);
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("onboarding-conditions"));
    const field = page.getByTestId("private-conditions-input");
    await field.fill("turned");
    await expect(field).toBeFocused();
    await resize(page, ON_ITS_SIDE);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("turned");
    expect((await readBands(page)).bottom).toEqual([]);
  } finally {
    await context.close();
  }
});

/**
 * What the walk between the bars reads at one stop. A band is D-279's, with
 * "as wide as the page" read against the body's own width.
 */
interface BarStop {
  name: string;
  /** Inside a band, or held by the viewport itself (the skip link once focused). */
  held: boolean;
  inBand: boolean;
  top: number;
  bottom: number;
  /** The bottom edge of the bands on the top edge, and the top edge of those on the bottom edge. */
  clearTop: number;
  clearBottom: number;
  viewportHeight: number;
  /** A multi-line text field's line height, else zero. */
  line: number;
  scrollY: number;
}

/**
 * Walk the page with the keyboard from one end to the other, through the
 * bars' own controls, and name every stop that went wrong. A control outside
 * the bars stands whole between them when the focus lands on it — one higher
 * than the room between them: its top edge under the top bar; a multi-line
 * text field, which the browser brings by its caret and not by its box: one
 * line of it. Landing on a control a pinned bar holds does not move the page.
 * The walk starts from a mark planted at the document's own start or end, so
 * it does not depend on where the focus was last.
 */
async function walkBetweenBars(
  page: Page,
  direction: "forward" | "backward",
): Promise<{
  off: string[];
  walked: number;
  inBand: number;
  bottomBand: boolean;
}> {
  const mark = `data-page-bars-between-${direction}`;
  await page.evaluate(
    ({ markName, back }) => {
      for (const seen of document.querySelectorAll(`[${markName}]`)) seen.removeAttribute(markName);
      const room = document.documentElement.scrollHeight - window.innerHeight;
      window.scrollTo(0, back ? room : 0);
      const start = document.createElement("span");
      start.tabIndex = -1;
      start.setAttribute("data-page-bars-start", "");
      start.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;outline:none";
      if (back) document.body.append(start);
      else document.body.prepend(start);
      start.focus({ preventScroll: true });
    },
    { markName: mark, back: direction === "backward" },
  );
  const off: string[] = [];
  let walked = 0;
  let inBand = 0;
  let bottomBand = false;
  let before = await page.evaluate(() => window.scrollY);
  for (let step = 0; step < 300; step += 1) {
    await page.keyboard.press(direction === "forward" ? "Tab" : "Shift+Tab");
    const stop = await page.evaluate((markName): BarStop | "end" => {
      const element = document.activeElement as HTMLElement | null;
      if (element === null || element === document.body) return "end";
      if (element.hasAttribute(markName) || element.hasAttribute("data-page-bars-start")) {
        return "end";
      }
      element.setAttribute(markName, "");
      const viewportHeight = document.documentElement.clientHeight;
      const pageWidth = document.body.getBoundingClientRect().width;
      let clearTop = 0;
      let clearBottom = viewportHeight;
      let isHeld = false;
      let isInBand = false;
      for (let up: HTMLElement | null = element; up !== null; up = up.parentElement) {
        if (getComputedStyle(up).position === "fixed") isHeld = true;
      }
      for (const band of document.body.querySelectorAll<HTMLElement>("*")) {
        const style = getComputedStyle(band);
        if (style.position !== "sticky" && style.position !== "fixed") continue;
        if (style.pointerEvents === "none" || style.visibility === "hidden") continue;
        const box = band.getBoundingClientRect();
        if (box.height < 1 || box.height >= viewportHeight - 1 || box.width < pageWidth - 1) {
          continue;
        }
        const onTop = Math.abs(box.top) <= 1;
        if (!onTop && Math.abs(box.bottom - viewportHeight) > 1) continue;
        if (band.contains(element)) isInBand = true;
        if (onTop) clearTop = Math.max(clearTop, box.bottom);
        else clearBottom = Math.min(clearBottom, box.top);
      }
      const rect = element.getBoundingClientRect();
      const own = getComputedStyle(element);
      const lineHeight = Number.parseFloat(own.lineHeight);
      return {
        name: element.getAttribute("data-testid") ?? element.tagName.toLowerCase(),
        held: isHeld || isInBand,
        inBand: isInBand,
        top: rect.top,
        bottom: rect.bottom,
        clearTop,
        clearBottom,
        viewportHeight,
        line:
          element.tagName === "TEXTAREA"
            ? Number.isNaN(lineHeight)
              ? Number.parseFloat(own.fontSize) * 1.2
              : lineHeight
            : 0,
        scrollY: window.scrollY,
      };
    }, mark);
    if (stop === "end") break;
    const moved = stop.scrollY - before;
    before = stop.scrollY;
    if (stop.clearBottom < stop.viewportHeight) bottomBand = true;
    if (stop.held) {
      if (stop.inBand) inBand += 1;
      if (Math.abs(moved) > EDGE_SLACK_PX) {
        off.push(`${stop.name}: the page moved ${moved.toFixed(1)}px for a control a bar holds`);
      }
      continue;
    }
    walked += 1;
    const height = stop.bottom - stop.top;
    const seen = Math.min(stop.bottom, stop.clearBottom) - Math.max(stop.top, stop.clearTop);
    const whole =
      height > stop.clearBottom - stop.clearTop
        ? stop.top >= stop.clearTop - EDGE_SLACK_PX && stop.top < stop.clearBottom
        : seen >= (stop.line > 0 ? Math.min(height, stop.line) : height) - EDGE_SLACK_PX;
    if (!whole) {
      off.push(
        `${stop.name} ${stop.top.toFixed(1)}–${stop.bottom.toFixed(1)}, clear ${stop.clearTop.toFixed(1)}–${stop.clearBottom.toFixed(1)}`,
      );
    }
  }
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    for (const start of document.querySelectorAll("[data-page-bars-start]")) start.remove();
  });
  return { off, walked, inBand, bottomBand };
}

/**
 * A new size, and the height of every bar on the page in the document's
 * hands (`handedLengthsSettled`): a jump made before a bar has handed its
 * new height over lands by the height the bar had at the size before.
 */
async function resizeAndSettle(page: Page, size: Size): Promise<void> {
  await resize(page, size);
  await handedLengthsSettled(page, { ...size, rails: false });
}

/**
 * Both ways; the walk met the page, the bars' own controls, and — read by
 * the walk's own rule — the bars the face is said to pin. With no bar pinned
 * (`top: false`) no stop is held by one: the bar's controls are stops like
 * the rest, whole on screen when the focus lands on them.
 */
async function expectClearBothWays(
  page: Page,
  bars: { bottom: boolean; top?: boolean },
): Promise<void> {
  const forward = await walkBetweenBars(page, "forward");
  const backward = await walkBetweenBars(page, "backward");
  for (const walk of [forward, backward]) {
    expect(walk.walked, "controls outside the bars").toBeGreaterThan(5);
    if (bars.top === false) expect(walk.inBand, "controls the bars hold").toBe(0);
    else expect(walk.inBand, "controls the bars hold").toBeGreaterThan(0);
    expect(walk.bottomBand, "a band on the bottom edge").toBe(bars.bottom);
  }
  expect({ forward: forward.off, backward: backward.off }).toEqual({
    forward: [],
    backward: [],
  });
}

/** The edges of the room between the pinned bars, read from the drawn page. */
function readClearRoom(page: Page): Promise<{ top: number; bottom: number }> {
  return page.evaluate(() => {
    const viewportHeight = document.documentElement.clientHeight;
    const pageWidth = document.body.getBoundingClientRect().width;
    const room = { top: 0, bottom: viewportHeight };
    for (const band of document.body.querySelectorAll<HTMLElement>("*")) {
      const style = getComputedStyle(band);
      if (style.position !== "sticky" && style.position !== "fixed") continue;
      if (style.pointerEvents === "none" || style.visibility === "hidden") continue;
      const box = band.getBoundingClientRect();
      if (box.height < 1 || box.height >= viewportHeight - 1 || box.width < pageWidth - 1) continue;
      if (Math.abs(box.top) <= 1) room.top = Math.max(room.top, box.bottom);
      else if (Math.abs(box.bottom - viewportHeight) <= 1) {
        room.bottom = Math.min(room.bottom, box.top);
      }
    }
    return room;
  });
}

for (const locale of LOCALES) {
  test(`onboarding-conditions @${locale}: what the keyboard reaches stands between the pinned bars, at each width in turn`, async ({
    browser,
  }, info) => {
    test.skip(skipOtherProjects(info.project.name), "mobile-light only");
    test.slow();
    const context = await openContext(browser, "onboarding-conditions", locale, false);
    const page = await context.newPage();
    try {
      await openStableTarget(page, "light", stableScanTarget("onboarding-conditions"));
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      const wide = await readBands(page);
      expect({ top: wide.top, bottom: wide.bottom }).toEqual({
        top: ["shell-header"],
        bottom: ["onboarding-conditions-footer"],
      });
      await expectClearBothWays(page, { bottom: true });
      // The same page, not loaded again: both bars are higher at this width.
      await resizeAndSettle(page, UPRIGHT);
      await expectClearBothWays(page, { bottom: true });
    } finally {
      await context.close();
    }
  });
}

for (const [face, touch, sizes] of [
  ["staff-jobs-new", false, [WINDOW, ZOOMED, ZOOMED_LOW]],
  ["candidate-home", true, [UPRIGHT]],
] as const) {
  test(`${face}: what the keyboard reaches stands under the shell bar while it is pinned, and on screen once it is not`, async ({
    browser,
  }, info) => {
    test.skip(skipOtherProjects(info.project.name), "mobile-light only");
    test.slow();
    const context = await openContext(browser, face, "ja", touch);
    const page = await context.newPage();
    try {
      await openStableTarget(page, "light", stableScanTarget(face));
      for (const size of sizes) {
        await resizeAndSettle(page, size);
        const pinned = size !== ZOOMED_LOW;
        await scrollTo(page, "middle");
        expect((await readBands(page)).top).toEqual(pinned ? ["shell-header"] : []);
        await expectClearBothWays(page, { bottom: false, top: pinned });
      }
    } finally {
      await context.close();
    }
  });
}

test("onboarding-conditions: a letter typed into a field just inside a pinned bar does not move the page", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  const context = await openContext(browser, "onboarding-conditions", "ja", false);
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("onboarding-conditions"));
    for (const edge of ["top", "bottom"] as const) {
      const room = await readClearRoom(page);
      expect(room.top).toBeGreaterThan(0);
      expect(room.bottom).toBeLessThan(WINDOW.height);
      // The first text field the page can scroll to 4px inside the bar's
      // edge, given the focus without a scroll.
      const placed = await page.evaluate(
        ({ at, clear }) => {
          const reach = document.documentElement.scrollHeight - window.innerHeight;
          for (const field of document.querySelectorAll<HTMLElement>(
            'main :is(textarea, input:not([type]), input:is([type="text"], [type="search"], [type="url"]))',
          )) {
            const rect = field.getBoundingClientRect();
            if (rect.height === 0 || field.matches(":disabled, [readonly]")) continue;
            // Over the foot bar, not a field that opens a list under itself:
            // the list's own moves are not this reading.
            if (at === "bottom" && field.matches('[role="combobox"]')) continue;
            const to =
              window.scrollY +
              (at === "top" ? rect.top - clear.top - 4 : rect.bottom - clear.bottom + 4);
            if (to < 0 || to > reach) continue;
            window.scrollTo(0, to);
            field.focus({ preventScroll: true });
            const now = field.getBoundingClientRect();
            return {
              gap: at === "top" ? now.top - clear.top : clear.bottom - now.bottom,
              scrollY: window.scrollY,
            };
          }
          return null;
        },
        { at: edge, clear: room },
      );
      expect(placed, `${edge}: a field the page can bring to the bar`).not.toBeNull();
      if (placed === null) continue;
      expect(placed.gap, `${edge}: the field stands just inside the bar`).toBeGreaterThanOrEqual(0);
      expect(placed.gap).toBeLessThanOrEqual(8);
      await page.keyboard.type("a");
      await expect
        .poll(() => page.evaluate(() => (document.activeElement as HTMLInputElement).value))
        .toContain("a");
      expect(await page.evaluate(() => window.scrollY), edge).toBe(placed.scrollY);
      await page.keyboard.press("Backspace");
    }
  } finally {
    await context.close();
  }
});

test("candidate-privacy: the skip link and a jump to a section land under the shell bar while it is pinned, and under the top edge once it is not", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  const context = await openContext(browser, "candidate-privacy", "ja", false);
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("candidate-privacy"));
    const gapUnderBar = (selector: string) =>
      page.evaluate((target) => {
        const header = document.querySelector('[data-testid="shell-header"]');
        const box = document.querySelector(target);
        if (header === null || box === null) return null;
        return box.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
      }, selector);
    expect((await readBands(page)).room, "the page is longer than the screen").toBeGreaterThan(0);
    await scrollTo(page, "end");
    await page.getByTestId("shell-skip-link").focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#main-content$/);
    expect((await readBands(page)).top).toEqual(["shell-header"]);
    // Soft assertions let the test check later landings even if a gap is wrong.
    expect
      .soft(await gapUnderBar("#main-content"), "skip link")
      .toBeGreaterThanOrEqual(-EDGE_SLACK_PX);

    // A window low enough that the section can reach the top edge. The jump
    // is the script's own (the room's ended lens jumps the same way): no
    // link of the app points at a section.
    await resizeAndSettle(page, ZOOMED);
    await scrollTo(page, "top");
    await page.evaluate(() => document.getElementById("shared")?.scrollIntoView());
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const jumped = await gapUnderBar("#shared");
    expect.soft(jumped, "script jump").toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
    expect.soft(jumped, "script jump").toBeLessThanOrEqual(24);

    // Lower than 15.5rem the bar scrolls with the page (D-384): both land
    // under the top edge itself, the section with its own step of air.
    await resizeAndSettle(page, ZOOMED_LOW);
    const topOf = (selector: string) =>
      page.evaluate(
        (target) => document.querySelector(target)?.getBoundingClientRect().top ?? null,
        selector,
      );
    await scrollTo(page, "end");
    await page.getByTestId("shell-skip-link").focus();
    await page.keyboard.press("Enter");
    expect((await readBands(page)).top).toEqual([]);
    const skipped = await topOf("#main-content");
    expect.soft(skipped, "skip link, bar not pinned").toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
    expect.soft(skipped, "skip link, bar not pinned").toBeLessThanOrEqual(24);
    await scrollTo(page, "top");
    await page.evaluate(() => document.getElementById("shared")?.scrollIntoView());
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const jumpedLow = await topOf("#shared");
    expect.soft(jumpedLow, "script jump, bar not pinned").toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
    expect.soft(jumpedLow, "script jump, bar not pinned").toBeLessThanOrEqual(24);

    // A document loaded on the section's address is scrolled by the browser
    // before the bar has handed its height over, and stays where it landed.
    const loaded = await context.newPage();
    await loaded.setViewportSize(ZOOMED);
    const privacy = stableScanTarget("candidate-privacy");
    // The same face at its section's address: the inventory's own URL, plus the `#`.
    await openStableTarget(loaded, "light", {
      ...privacy,
      url: `${privacy.url}#shared`,
    } as typeof privacy);
    expect(await loaded.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    expect
      .soft(
        await loaded.evaluate(() => {
          const header = document.querySelector('[data-testid="shell-header"]');
          const section = document.getElementById("shared");
          if (header === null || section === null) return null;
          return section.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
        }),
        "loaded document",
      )
      .toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
  } finally {
    await context.close();
  }
});

test("anonymous-public-job: PageDown passes no line behind the pinned action bar", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  const context = await openContext(browser, "anonymous-public-job", "ja", false);
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("anonymous-public-job"));
    await resizeAndSettle(page, ZOOMED);
    await scrollTo(page, "top");
    const room = await readClearRoom(page);
    expect(room.bottom, "the action bar is pinned").toBeLessThan(ZOOMED.height);
    await page.mouse.move(5, 5);
    await page.keyboard.press("PageDown");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    // The scroll may be animated: read it once it stands.
    let moved = -1;
    await expect
      .poll(async () => {
        const previous = moved;
        moved = await page.evaluate(() => window.scrollY);
        return moved === previous;
      })
      .toBe(true);
    expect(moved).toBeLessThanOrEqual(room.bottom - room.top);
  } finally {
    await context.close();
  }
});
