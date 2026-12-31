import { type Browser, expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import { readVrtClock } from "../../helpers/vrt-clock";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * What the candidate's calendar paints where a face outside its grid meets
 * the grid's own layers (design §8 “Overlay stacking order”, D-352). The grid closes
 * its stacking, so its hatch, blocks and now line order among themselves
 * only, and the card, the narrow bottom sheet and the shell header paint
 * above every one of them. Three places are read, each by the element drawn
 * at one point:
 *
 * - 1280, mouse: the card dated the day after today, its start an hour before
 *   now, sits over today's column where the now line crosses it — the card is
 *   drawn there.
 * - 390, touch: the card is the bottom sheet; the page and the grid are
 *   scrolled until the now line runs under the sheet — the sheet is drawn
 *   there.
 * - 320×568, touch: the grid and the page are scrolled until a block runs
 *   under the sticky shell header — the header is drawn there.
 *
 * The three popovers wear the card's shell (`popoverShellClasses()`), so the
 * card and the sheet stand for them. The browser clock is fixed to Thursday
 * 12:00 JST of the VRT clock's week before the calendar mounts, so today is a
 * column whose neighbour places the card over it, whatever day the lane runs.
 * Nothing on the page is moved by hand: the card's fields and scrolling put
 * every face where it is read. The line ignores the pointer, so it takes the
 * pointer for the one read and gives it back. Nothing is saved.
 *
 * Only `desktop-light` runs it — paint order does not change with the theme,
 * and the widths are the spec's own.
 */
const TARGET = "candidate-home";
const REALM = "candidate";
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Monday-based weekday of the fixed clock: Thursday, the week's fourth column. */
const TODAY_WEEKDAY = 3;
/** Steps of the window before the seed's blocks count as missing. */
const SEEK_STEPS = 12;

/** Thursday 12:00 JST of the VRT clock's week, and its date and the next. */
async function thursdayNoon(): Promise<{ instant: Date; today: string; tomorrow: string }> {
  const vrt = await readVrtClock();
  const local = new Date(vrt.getTime() + JST_OFFSET_MS);
  const weekday = (local.getUTCDay() + 6) % 7;
  const dateOf = (offsetDays: number) =>
    new Date(local.getTime() + offsetDays * DAY_MS).toISOString().slice(0, 10);
  const today = dateOf(TODAY_WEEKDAY - weekday);
  return {
    instant: new Date(`${today}T12:00:00+09:00`),
    today,
    tomorrow: dateOf(TODAY_WEEKDAY - weekday + 1),
  };
}

async function openCalendar(
  browser: Browser,
  touch: boolean,
): Promise<{ page: Page; close: () => Promise<void>; today: string; tomorrow: string }> {
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "desktop", theme: "light" }),
    ...(touch ? { hasTouch: true } : {}),
    storageState: VRT_STABLE_REALMS[REALM].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  await openStableTarget(page, "light", stableScanTarget(TARGET));
  const clock = await thursdayNoon();
  // The calendar mounts on the press below and reads its `now` then.
  await page.clock.setFixedTime(clock.instant);
  await page.locator('nav a[href="/calendar"]:visible').first().click();
  await expect(page.getByTestId("availability-calendar")).toBeVisible();
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
  return {
    page,
    close: () => context.close(),
    today: clock.today,
    tomorrow: clock.tomorrow,
  };
}

async function openCard(page: Page): Promise<void> {
  await expect(async () => {
    await page.getByTestId("availability-add-button").click();
    await expect(page.getByTestId("availability-add-card")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

/** One painted frame after the scrolls, so the read meets a drawn page. */
const nextFrame = (page: Page) =>
  page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));

type PointRead = {
  /** The point lies on both faces, inside the scroll region's visible part. */
  shared: boolean;
  /** The face expected on top is the one drawn there. */
  drawn: boolean;
  /** What is drawn there, by test id or tag. */
  hit: string;
};

/**
 * The element drawn where the now line crosses `faceTestId`. The line is
 * `pointer-events: none`, which hit-testing skips; it takes the pointer for
 * this read only, so a line painted above the face is what the read returns.
 */
function readLineUnder(page: Page, faceTestId: string): Promise<PointRead> {
  return page.evaluate((faceTestId) => {
    const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const face = byId(faceTestId);
    const line = byId("availability-now-line");
    const region = byId("availability-scroll-region");
    if (face === null || line === null || region === null) {
      return { shared: false, drawn: false, hit: "missing" };
    }
    const f = face.getBoundingClientRect();
    const l = line.getBoundingClientRect();
    const r = region.getBoundingClientRect();
    const left = Math.max(f.left, l.left, r.left) + 2;
    const right = Math.min(f.right, l.right, r.right) - 2;
    const y = l.top + l.height / 2;
    const shared =
      right > left && y > Math.max(f.top, r.top) + 2 && y < Math.min(f.bottom, r.bottom) - 2;
    line.style.pointerEvents = "auto";
    const el = document.elementFromPoint((left + right) / 2, y);
    line.style.pointerEvents = "";
    return {
      shared,
      drawn: el !== null && face.contains(el),
      hit:
        el === line
          ? "availability-now-line"
          : (el?.getAttribute("data-testid") ?? el?.tagName ?? "none"),
    };
  }, faceTestId);
}

test.beforeEach(({ browserName: _browserName }, testInfo) => {
  test.skip(
    themeForProject(testInfo.project.name) !== "light" ||
      viewportForProject(testInfo.project.name) !== "desktop",
    "Only desktop-light checks stacking order because the test sets its own viewport and theme has no effect",
  );
});

test("draws the card above the current time line at 1280px with a mouse", async ({
  browser,
}, testInfo) => {
  // The card dated tomorrow, an hour before now, over today's column.
  const mouse = await openCalendar(browser, false);
  try {
    const { page } = mouse;
    await expect(page.getByTestId("availability-now-line")).toHaveCount(1);
    await openCard(page);
    await page.getByTestId("availability-card-date").fill(mouse.tomorrow);
    await page.getByTestId("availability-card-start").fill("11:00");
    await page.getByTestId("availability-now-line").evaluate((line) => {
      line.scrollIntoView({ block: "center" });
    });
    await nextFrame(page);
    const read = await readLineUnder(page, "availability-add-card");
    await testInfo.attach("card-1280.json", { body: JSON.stringify(read, null, 2) });
    expect(read.shared, "the card lies over today's column where the now line runs").toBe(true);
    expect(read.drawn, `the card is drawn over the now line (drawn: ${read.hit})`).toBe(true);
  } finally {
    await mouse.close();
  }
});

test("draws the bottom sheet above the current time line at 390px on touchscreens", async ({
  browser,
}, testInfo) => {
  // The card is the bottom sheet; the now line is scrolled under it.
  const touch = await openCalendar(browser, true);
  try {
    const { page } = touch;
    await page.setViewportSize({ width: 390, height: 844 });
    await openCard(page);
    await page.getByTestId("availability-card-date").fill(touch.today);
    await expect(page.getByTestId("availability-now-line")).toHaveCount(1);
    await page.evaluate(() => {
      const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const sheet = byId("availability-add-card");
      const region = byId("availability-scroll-region");
      if (sheet === null || region === null) return;
      // The page: half of the scroll region under the sheet's top edge.
      const r = region.getBoundingClientRect();
      const s = sheet.getBoundingClientRect();
      window.scrollBy(0, r.top - (s.top - r.height / 2));
    });
    await page.evaluate(() => {
      const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const sheet = byId("availability-add-card");
      const region = byId("availability-scroll-region");
      const line = byId("availability-now-line");
      if (sheet === null || region === null || line === null) return;
      // The grid: the now line in the middle of what the sheet covers of it.
      const r = region.getBoundingClientRect();
      const s = sheet.getBoundingClientRect();
      const middle = (Math.max(r.top, s.top) + Math.min(r.bottom, s.bottom, innerHeight)) / 2;
      region.scrollTop += line.getBoundingClientRect().top - middle;
    });
    await nextFrame(page);
    const read = await readLineUnder(page, "availability-add-card");
    await testInfo.attach("sheet-390.json", { body: JSON.stringify(read, null, 2) });
    expect(read.shared, "the now line runs under the bottom sheet").toBe(true);
    expect(read.drawn, `the sheet is drawn over the now line (drawn: ${read.hit})`).toBe(true);
  } finally {
    await touch.close();
  }
});

test("keeps the shell header above slot blocks while scrolling at 320×568 on touchscreens", async ({
  browser,
}, testInfo) => {
  const touch = await openCalendar(browser, true);
  try {
    const { page } = touch;
    await page.setViewportSize({ width: 320, height: 568 });
    const blocks = page.locator('button[data-testid^="availability-block-"]');
    for (let step = 0; step < SEEK_STEPS && (await blocks.count()) === 0; step += 1) {
      await page.getByTestId("availability-next").click();
    }
    await expect(blocks.first(), "the seed draws a block in a reachable window").toBeVisible();
    const testId = await blocks.first().getAttribute("data-testid");
    if (testId === null) throw new Error("the block has no test id");

    await page.evaluate((testId) => {
      const block = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      const region = document.querySelector<HTMLElement>(
        '[data-testid="availability-scroll-region"]',
      );
      if (block === null || region === null) return;
      // The grid: the block's top edge 30px under the region's top edge.
      region.scrollTop +=
        block.getBoundingClientRect().top - region.getBoundingClientRect().top - 30;
    }, testId);
    await page.evaluate((testId) => {
      const block = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      const header = document.querySelector<HTMLElement>('[data-testid="shell-header"]');
      if (block === null || header === null) return;
      // The page: the block's top edge at the middle of the sticky header.
      const h = header.getBoundingClientRect();
      window.scrollBy(0, block.getBoundingClientRect().top - (h.top + h.bottom) / 2);
    }, testId);
    await nextFrame(page);

    const read = await page.evaluate((testId): PointRead => {
      const block = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      const header = document.querySelector<HTMLElement>('[data-testid="shell-header"]');
      const region = document.querySelector<HTMLElement>(
        '[data-testid="availability-scroll-region"]',
      );
      if (block === null || header === null || region === null) {
        return { shared: false, drawn: false, hit: "missing" };
      }
      const b = block.getBoundingClientRect();
      const h = header.getBoundingClientRect();
      const r = region.getBoundingClientRect();
      const x = b.left + b.width / 2;
      const y = (Math.max(b.top, r.top, h.top) + h.bottom) / 2;
      const shared =
        y > Math.max(b.top, r.top, h.top) + 1 &&
        y < Math.min(b.bottom, r.bottom, h.bottom) - 1 &&
        x > h.left &&
        x < h.right;
      const el = document.elementFromPoint(x, y);
      return {
        shared,
        drawn: el !== null && header.contains(el),
        hit: el?.getAttribute("data-testid") ?? el?.tagName ?? "none",
      };
    }, testId);
    await testInfo.attach("header-320x568.json", { body: JSON.stringify(read, null, 2) });
    expect(read.shared, "the block runs under the shell header").toBe(true);
    expect(read.drawn, `the header is drawn over the block (drawn: ${read.hit})`).toBe(true);
  } finally {
    await touch.close();
  }
});
