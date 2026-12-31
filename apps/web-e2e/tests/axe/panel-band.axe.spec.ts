import { type Browser, expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import { pinLocale } from "../../helpers/entrance-catalog";
import { TEXT_SPACING_CSS } from "../../helpers/reflow-geometry";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
  type VrtStableRealm,
  type VrtStableScanTargetId,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";

/**
 * The slide-over's pinned band, read on the three open-panel faces of the
 * stable inventory. A picture holds no rule about height, so a band that
 * grows to most of a phone's screen passes the visual lane as "today's
 * shape"; this spec reads the boxes instead.
 *
 * On a small phone (320×568, touch), in both locales and again under the WCAG
 * 1.4.12 text-spacing override: the band takes at most half the viewport's
 * height, the name's box does not meet Expand or Close, the two summary
 * sentences are not drawn in the band, and with the panel scrolled to its end
 * the band is still at the top with Close in view (the two list panels' seeded
 * bodies are taller than that screen; the evaluator's is not, and is read as
 * it stands). On a desktop window
 * (1280×720, where the panel is the 42rem column) the wide shape stands: the
 * name and Close share a row, and the faces whose seed carries the
 * summary draw it in the band.
 *
 * A panel lower than 30rem pins less (D-329), and the same pages are read
 * again at four low sizes with touch — a phone on its side (844×390, 667×375)
 * and a window zoomed to 400% (320×256, 320×180) — and at 320×256 and
 * 320×180 with a mouse: only Expand and Close and the list panels' position
 * and Previous and Next are pinned, in at most half the screen's height, the name
 * is outside what is pinned and under it, and the summary sentences are not
 * drawn. A phone on its side has the buttons in one row; 320×256 has two,
 * Close above Previous. At 320×180 a list panel pins one row (D-385):
 * Previous, Next and Close, with the position and Expand in a row of their
 * own under the name, outside what is pinned; a panel that walks no list
 * keeps Expand pinned there. One Expand and one position are drawn in
 * every shape. In English under the spacing override the three buttons are
 * within two pixels of the row's width: where the font makes them wider they
 * wrap, and the pinned box is then read against two thirds of the screen.
 * With the panel scrolled to its end the pinned box is
 * still at the top, Close and each enabled Previous or Next button are
 * whole inside the screen with nothing drawn over them, and the name has
 * moved up by exactly the scroll, and the button that held the focus on the
 * tall panel still holds it at every low size. No size here is a font's: the reads are
 * relations between boxes and fractions of the screen.
 *
 * The list panels are then opened once more and made 320×180: Tab walks
 * Close, each enabled Previous or Next button, then Expand; with the
 * focus on Expand the window grown to 320×256 and made low again leaves the
 * focus on the Expand that is drawn; pressed, it opens the subject's own page.
 *
 * Only `mobile-light` runs it — a box does not change with the theme, and the
 * sizes are the spec's own. The mouse's low reads are in ja alone (the desktop
 * context opens no second locale), and no face here shows a notice — the
 * notices' low read is `panel-notice.axe.spec.ts`.
 */
const FACES: readonly {
  target: VrtStableScanTargetId;
  realm: VrtStableRealm;
  /** The seeded subject carries the summary sentences (the wide shape draws them). */
  summary: boolean;
  /** The seeded body is taller than the small phone: the pinned read has a scroll to stand against. */
  scrolls: boolean;
  /** A list panel: its band carries the position and Previous and Next. */
  walks: boolean;
}[] = [
  { target: "find-job-room-panel", realm: "find", summary: true, scrolls: true, walks: true },
  { target: "staff-decisions-panel", realm: "staff", summary: true, scrolls: true, walks: true },
  { target: "staff-evaluate-panel", realm: "staff", summary: false, scrolls: false, walks: false },
];

const NARROW = { width: 320, height: 568 } as const;
const WIDE = { width: 1280, height: 720 } as const;
/**
 * The low stops: panels under 30rem high. `share` is the most of the screen's
 * height the pinned box may take; `rows` is how the buttons stand — a phone
 * on its side is wide enough for one row, 320 is not. `flows`: a list panel
 * lower than 15.5rem and that narrow pins Previous, Next and Close alone, in one
 * row, and the position and Expand stand under the name (D-385).
 */
const LOW = [
  { width: 844, height: 390, share: 1 / 2, rows: 1, flows: false },
  { width: 667, height: 375, share: 1 / 2, rows: 1, flows: false },
  { width: 320, height: 256, share: 1 / 2, rows: 2, flows: false },
  { width: 320, height: 180, share: 1 / 2, rows: 1, flows: true },
] as const;
/** The low stops the mouse reads: the 400% zoom of a 1280×1024 and of a 1280×720 window. */
const LOW_FINE = [LOW[2], LOW[3]] as const;
const LOCALES = ["ja", "en"] as const;
/** Sub-pixel slack for a box read against another box or the viewport's edge. */
const EDGE_SLACK_PX = 0.5;

interface Box {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface BandReading {
  /** The box pinned to the top: the nearest sticky box around Close. */
  band: Box;
  /** Such a box exists. */
  bandPinned: boolean;
  /** The pinned box paints an opaque ground of its own and a line under it that can be seen. */
  bandFaced: boolean;
  /** The dialog's name: the one element its `aria-labelledby` points at. */
  title: Box;
  /** The name is inside the pinned box. */
  titlePinned: boolean;
  close: Box;
  /** Expand as drawn: the one of its seats that has a box. */
  expand: Box | null;
  expandPinned: boolean;
  /** The position, as drawn, where the panel has one. */
  position: Box | null;
  positionPinned: boolean;
  /** An Expand button or a position drawn more than once. */
  drawnTwice: string[];
  /** Previous and Next, where the panel has them; `enabled` = it can be pressed. */
  prev: (Box & { enabled: boolean }) | null;
  next: (Box & { enabled: boolean }) | null;
  /** The summary sentences' element is drawn (it exists and has a box). */
  summaryDrawn: boolean;
  /** Each named control answers a press at its own centre: nothing is drawn over it. */
  covered: string[];
  viewportHeight: number;
  viewportWidth: number;
  coarse: boolean;
  panelScrollTop: number;
  panelScrollRoom: number;
}

function readBand(page: Page): Promise<BandReading> {
  return page.evaluate(() => {
    const box = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
    };
    const panels = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].filter(
      (element) => element.getClientRects().length > 0,
    );
    const panel = panels[0];
    if (panels.length !== 1 || panel === undefined) {
      throw new Error(`expected one open panel, found ${panels.length}`);
    }
    const close = panel.querySelector<HTMLElement>('[data-testid="slide-over-close"]');
    // What is pinned is read from the drawn page, not from a class name: the
    // nearest box around Close that the browser holds with `position: sticky`
    // (an element that draws no box holds nothing). With none, the buttons'
    // own row stands in, so the reads below say what went wrong.
    const holds = (element: HTMLElement) =>
      getComputedStyle(element).position === "sticky" && element.getClientRects().length > 0;
    let band: HTMLElement | null = close;
    while (band !== null && band !== panel && !holds(band)) band = band.parentElement;
    const bandPinned = band !== null && band !== panel;
    if (!bandPinned) band = close?.parentElement ?? null;
    const title = document.getElementById(panel.getAttribute("aria-labelledby") ?? "");
    if (!close || !band || !title) {
      throw new Error("the panel has no Close, or no name");
    }
    if (title.getBoundingClientRect().height <= 0 || (title.textContent ?? "").trim() === "") {
      throw new Error("the panel's name is not drawn");
    }
    if (panel.querySelectorAll(`#${CSS.escape(title.id)}`).length !== 1) {
      throw new Error("the panel's name is not one element");
    }
    // Expand and the position have a seat in the pinned box and one under
    // the name; a shape draws one of the two.
    const drawnTwice: string[] = [];
    const drawn = (name: string, testIds: string[]): HTMLElement | null => {
      const seats = testIds
        .map((testId) => panel.querySelector<HTMLElement>(`[data-testid="${testId}"]`))
        .filter((seat) => seat !== null && seat.getClientRects().length > 0);
      if (seats.length > 1) drawnTwice.push(name);
      return seats[0] ?? null;
    };
    const expand = drawn("Expand", ["slide-over-expand", "slide-over-flow-expand"]);
    const position = drawn("position", ["panel-position", "slide-over-flow-position"]);
    const summary = panel.querySelector('[data-testid="panel-band"]');
    const walk = (testId: string) => {
      const element = panel.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
      return element === null ? null : { ...box(element), enabled: !element.disabled };
    };
    const covered: string[] = [];
    for (const testId of ["slide-over-close", "panel-prev", "panel-next"]) {
      const element = panel.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
      if (element === null || element.disabled) continue;
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(
        (rect.left + rect.right) / 2,
        (rect.top + rect.bottom) / 2,
      );
      if (hit === null || !element.contains(hit)) covered.push(testId);
    }
    return {
      band: box(band),
      bandPinned,
      bandFaced: (() => {
        const style = getComputedStyle(band);
        // A computed colour spells its alpha only when it is under 1:
        // `rgba(…, a)` or `… / a)`. The ground must be opaque; the line may
        // be a faint token, but not an unseen one.
        const ground = style.backgroundColor;
        const line = style.borderBottomColor;
        const unseen = (colour: string) => colour === "transparent" || /(,|\/)\s*0\)$/.test(colour);
        return (
          !unseen(ground) &&
          !ground.startsWith("rgba(") &&
          !ground.includes("/") &&
          style.borderBottomStyle === "solid" &&
          Number.parseFloat(style.borderBottomWidth) >= 1 &&
          !unseen(line)
        );
      })(),
      title: box(title),
      titlePinned: band.contains(title),
      close: box(close),
      expand: expand === null ? null : box(expand),
      expandPinned: expand !== null && band.contains(expand),
      position: position === null ? null : box(position),
      positionPinned: position !== null && band.contains(position),
      drawnTwice,
      prev: walk("panel-prev"),
      next: walk("panel-next"),
      summaryDrawn: summary !== null && summary.getClientRects().length > 0,
      covered,
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      coarse: matchMedia("(pointer: coarse)").matches,
      panelScrollTop: panel.scrollTop,
      panelScrollRoom: panel.scrollHeight - panel.clientHeight,
    };
  });
}

const meets = (a: Box, b: Box): boolean =>
  a.left < b.right - EDGE_SLACK_PX &&
  b.left < a.right - EDGE_SLACK_PX &&
  a.top < b.bottom - EDGE_SLACK_PX &&
  b.top < a.bottom - EDGE_SLACK_PX;

const sharesRow = (a: Box, b: Box): boolean =>
  a.top < b.bottom - EDGE_SLACK_PX && b.top < a.bottom - EDGE_SLACK_PX;

async function scrollPanelToEnd(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const panel of document.querySelectorAll<HTMLElement>('[role="dialog"]')) {
      panel.scrollTop = panel.scrollHeight;
    }
  });
}

async function scrollPanelToTop(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const panel of document.querySelectorAll<HTMLElement>('[role="dialog"]')) {
      panel.scrollTop = 0;
    }
  });
}

/** Focus Next when it can be pressed, else Previous, else Close; says which. */
function focusAHand(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    for (const testId of ["panel-next", "panel-prev", "slide-over-close"]) {
      const hand = document.querySelector<HTMLButtonElement>(
        `[role="dialog"] [data-testid="${testId}"]`,
      );
      if (hand === null || hand.disabled) continue;
      hand.focus({ preventScroll: true });
      return document.activeElement?.getAttribute("data-testid") ?? null;
    }
    return null;
  });
}

const focusedHand = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);

const inside = (inner: Box, outer: Box): boolean =>
  inner.left >= outer.left - EDGE_SLACK_PX &&
  inner.right <= outer.right + EDGE_SLACK_PX &&
  inner.top >= outer.top - EDGE_SLACK_PX &&
  inner.bottom <= outer.bottom + EDGE_SLACK_PX;

/**
 * One low stop, read on the page as it stands (the caller sized the window):
 * what is pinned, how much of the screen it takes, where the name is, how the
 * buttons stand, and — scrolled to the end — that the hands are still whole
 * on screen with nothing over them. Leaves the panel scrolled to the top.
 */
async function readLowStop(
  page: Page,
  stop: (typeof LOW)[number],
  at: string,
  walks: boolean,
  /**
   * The three pinned buttons of the lowest shape are within a pixel or two of
   * the row's width in English under the spacing override, and whether they
   * fit turns on the font: where they do not, they wrap as the buttons of
   * 320×256 do, and the pinned box may take what that shape was given at
   * this height before — two thirds.
   */
  tight = false,
): Promise<void> {
  await scrollPanelToTop(page);
  const opened = await readBand(page);
  const wrapped =
    tight && stop.flows && walks && opened.prev !== null && !sharesRow(opened.close, opened.prev);
  const share = wrapped ? 2 / 3 : stop.share;
  const rows = wrapped ? 2 : stop.rows;
  expect(opened.viewportHeight, `${at}: the window's height`).toBe(stop.height);
  expect(opened.viewportWidth, `${at}: the window's width`).toBe(stop.width);
  const screen: Box = { top: 0, left: 0, right: stop.width, bottom: stop.height };

  // AC1: the pinned box leaves room to read, and the name is not in it.
  expect.soft(opened.bandPinned, `${at}: a box around the close button is pinned`).toBe(true);
  expect
    .soft(opened.band.bottom - opened.band.top, `${at}: the pinned box's height`)
    .toBeLessThanOrEqual(stop.height * share);
  expect
    .soft(Math.abs(opened.band.top), `${at}: the pinned box is at the top`)
    .toBeLessThanOrEqual(EDGE_SLACK_PX);
  // What scrolls under the pinned box must not show through it.
  expect.soft(opened.bandFaced, `${at}: the pinned box has its ground and its line`).toBe(true);
  expect.soft(opened.titlePinned, `${at}: the name is inside the pinned box`).toBe(false);
  expect
    .soft(opened.title.top, `${at}: the name stands under the pinned box`)
    .toBeGreaterThanOrEqual(opened.band.bottom - EDGE_SLACK_PX);
  // AC4: the summary sentences are not drawn anywhere in a low panel.
  expect.soft(opened.summaryDrawn, `${at}: the summary sentences are drawn`).toBe(false);

  // AC3: how the buttons stand. The panel that walks has all four.
  expect(
    opened.prev !== null && opened.next !== null,
    `${at}: the panel has its walk buttons`,
  ).toBe(walks);
  expect.soft(opened.drawnTwice, `${at}: drawn in both of its seats`).toEqual([]);
  expect(opened.position !== null, `${at}: the panel says its position`).toBe(walks);
  const flows = stop.flows && walks;
  const buttons: [string, Box][] = [["Close", opened.close]];
  if (flows) {
    // The position and Expand left the pinned box for a row under the name.
    const { expand, position } = opened;
    if (expand === null || position === null) {
      throw new Error(`${at}: a list panel draws Expand and its position`);
    }
    expect.soft(opened.expandPinned, `${at}: the expand link is inside the pinned box`).toBe(false);
    expect.soft(opened.positionPinned, `${at}: the position is inside the pinned box`).toBe(false);
    expect
      .soft(expand.top, `${at}: Expand stands under the name`)
      .toBeGreaterThanOrEqual(opened.title.bottom - EDGE_SLACK_PX);
    expect
      .soft(sharesRow(position, expand), `${at}: the position and Expand share a row`)
      .toBe(true);
    expect
      .soft(position.right, `${at}: the position is at the left of Expand`)
      .toBeLessThanOrEqual(expand.left + EDGE_SLACK_PX);
    expect
      .soft(expand.right, `${at}: Expand ends inside the screen`)
      .toBeLessThanOrEqual(stop.width + EDGE_SLACK_PX);
  } else {
    if (opened.expand !== null) buttons.push(["Expand", opened.expand]);
    if (opened.position !== null) {
      expect.soft(opened.positionPinned, `${at}: the position is inside the pinned box`).toBe(true);
    }
  }
  if (opened.prev !== null) buttons.push(["Previous", opened.prev]);
  if (opened.next !== null) buttons.push(["Next", opened.next]);
  for (const [name, button] of buttons) {
    expect.soft(inside(button, opened.band), `${at}: ${name} is inside the pinned box`).toBe(true);
    for (const [otherName, other] of buttons) {
      if (otherName <= name) continue;
      expect.soft(meets(button, other), `${at}: ${name} meets ${otherName}`).toBe(false);
    }
  }
  if (opened.prev !== null) {
    if (rows === 1) {
      expect
        .soft(sharesRow(opened.close, opened.prev), `${at}: Close and Previous share a row`)
        .toBe(true);
    } else {
      expect
        .soft(opened.close.bottom, `${at}: Close's row is above Previous's`)
        .toBeLessThanOrEqual(opened.prev.top + EDGE_SLACK_PX);
    }
  }
  expect.soft(opened.covered, `${at}: something is drawn over a hand`).toEqual([]);

  // AC2: scrolled to the end, the hands are still there and the name went with the body.
  await scrollPanelToEnd(page);
  const scrolled = await readBand(page);
  expect
    .soft(Math.abs(scrolled.band.top), `${at}: the pinned box's top after the scroll`)
    .toBeLessThanOrEqual(EDGE_SLACK_PX);
  expect
    .soft(inside(scrolled.close, screen), `${at}: Close is whole on screen after the scroll`)
    .toBe(true);
  for (const [name, walk] of [
    ["Previous", scrolled.prev],
    ["Next", scrolled.next],
  ] as const) {
    if (walk === null || !walk.enabled) continue;
    expect
      .soft(inside(walk, screen), `${at}: ${name} is whole on screen after the scroll`)
      .toBe(true);
  }
  expect
    .soft(scrolled.covered, `${at}: something is drawn over a hand after the scroll`)
    .toEqual([]);
  // Every seeded body is taller than a low panel: there is a scroll to stand against.
  expect(scrolled.panelScrollTop, `${at}: the panel scrolled`).toBeGreaterThan(0);
  expect
    .soft(
      Math.abs(opened.title.top - scrolled.panelScrollTop - scrolled.title.top),
      `${at}: the name moved up with the body`,
    )
    .toBeLessThanOrEqual(EDGE_SLACK_PX);
  await scrollPanelToTop(page);
}

async function readNarrow(browser: Browser, entry: (typeof FACES)[number]): Promise<void> {
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "mobile", theme: "light" }),
    viewport: NARROW,
    hasTouch: true,
    storageState: VRT_STABLE_REALMS[entry.realm].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  try {
    for (const locale of LOCALES) {
      if (locale === "en") {
        await pinLocale(context, `http://localhost:${E2E_PORT}`, "en");
      }
      await openStableTarget(page, "light", stableScanTarget(entry.target));
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      for (const spacing of ["plain", "wide"] as const) {
        if (spacing === "wide") {
          await page.addStyleTag({ content: TEXT_SPACING_CSS });
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
        }
        const at = `${entry.target} ${locale} ${NARROW.width}×${NARROW.height}${spacing === "wide" ? " +spacing" : ""}`;
        const opened = await readBand(page);
        expect(opened.viewportHeight).toBe(NARROW.height);
        expect(opened.bandPinned, `${at}: a box around the close button is pinned`).toBe(true);
        expect.soft(opened.drawnTwice, `${at}: drawn in both of its seats`).toEqual([]);
        expect.soft(opened.titlePinned, `${at}: the name is inside the pinned band`).toBe(true);
        expect
          .soft(opened.band.bottom - opened.band.top, `${at}: the band's height`)
          .toBeLessThanOrEqual(NARROW.height / 2);
        expect
          .soft(meets(opened.title, opened.close), `${at}: the name meets the close button`)
          .toBe(false);
        if (opened.expand !== null) {
          expect
            .soft(meets(opened.title, opened.expand), `${at}: the name meets the expand link`)
            .toBe(false);
          // The buttons' row is above the name's.
          expect
            .soft(opened.expand.bottom, `${at}: the expand link sits above the name`)
            .toBeLessThanOrEqual(opened.title.top + EDGE_SLACK_PX);
        }
        expect
          .soft(opened.close.bottom, `${at}: the close button sits above the name`)
          .toBeLessThanOrEqual(opened.title.top + EDGE_SLACK_PX);
        expect
          .soft(opened.summaryDrawn, `${at}: the summary sentences are drawn in the band`)
          .toBe(false);

        // The band stays pinned: with the body scrolled to its end, Close is in view.
        if (entry.scrolls) {
          expect(
            opened.panelScrollRoom,
            `${at}: the panel's body is taller than the screen`,
          ).toBeGreaterThan(0);
        }
        await scrollPanelToEnd(page);
        const scrolled = await readBand(page);
        if (entry.scrolls) {
          expect(scrolled.panelScrollTop, `${at}: the panel scrolled`).toBeGreaterThan(0);
        }
        expect
          .soft(Math.abs(scrolled.band.top), `${at}: the band's top after the scroll`)
          .toBeLessThanOrEqual(EDGE_SLACK_PX);
        expect
          .soft(scrolled.close.top, `${at}: the close button after the scroll`)
          .toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
        expect
          .soft(scrolled.close.bottom, `${at}: the close button after the scroll`)
          .toBeLessThanOrEqual(NARROW.height + EDGE_SLACK_PX);
        await page.evaluate(() => {
          for (const panel of document.querySelectorAll<HTMLElement>('[role="dialog"]')) {
            panel.scrollTop = 0;
          }
        });

        // The same page, made low: no second open. The focus a person holds
        // stays on its button across the boundary — the shapes are CSS alone.
        const held = await focusAHand(page);
        for (const stop of LOW) {
          await page.setViewportSize({ width: stop.width, height: stop.height });
          expect
            .soft(await focusedHand(page), `${at} → ${stop.width}×${stop.height}: the focus`)
            .toBe(held);
          await readLowStop(
            page,
            stop,
            `${entry.target} ${locale} ${stop.width}×${stop.height}${spacing === "wide" ? " +spacing" : ""}`,
            entry.walks,
            locale === "en" && spacing === "wide",
          );
        }
        await page.setViewportSize(NARROW);
        expect.soft(await focusedHand(page), `${at}: the focus, back on the tall panel`).toBe(held);
        // The low reads opened no popup and shot no picture: the pointer is still a finger.
        expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      }
    }
  } finally {
    await context.close();
  }
}

async function readWide(browser: Browser, entry: (typeof FACES)[number]): Promise<void> {
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "desktop", theme: "light" }),
    viewport: WIDE,
    storageState: VRT_STABLE_REALMS[entry.realm].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget(entry.target));
    const at = `${entry.target} ${WIDE.width}×${WIDE.height}`;
    const read = await readBand(page);
    expect(read.bandPinned, `${at}: a box around the close button is pinned`).toBe(true);
    expect.soft(read.drawnTwice, `${at}: drawn in both of its seats`).toEqual([]);
    expect.soft(read.titlePinned, `${at}: the name is inside the pinned band`).toBe(true);
    expect
      .soft(sharesRow(read.title, read.close), `${at}: the name and the close button share a row`)
      .toBe(true);
    expect
      .soft(read.close.left, `${at}: the close button is to the right of the name`)
      .toBeGreaterThanOrEqual(read.title.right - EDGE_SLACK_PX);
    expect
      .soft(read.summaryDrawn, `${at}: the summary sentences are drawn in the band`)
      .toBe(entry.summary);

    // The same page, made low under a mouse, plain and with the spacing override.
    expect(read.coarse, `${at}: the pointer is a mouse`).toBe(false);
    for (const spacing of ["plain", "wide"] as const) {
      if (spacing === "wide") {
        await page.addStyleTag({ content: TEXT_SPACING_CSS });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
      }
      for (const stop of LOW_FINE) {
        await page.setViewportSize({ width: stop.width, height: stop.height });
        await readLowStop(
          page,
          stop,
          `${entry.target} ja ${stop.width}×${stop.height} mouse${spacing === "wide" ? " +spacing" : ""}`,
          entry.walks,
        );
      }
    }
  } finally {
    await context.close();
  }
}

const LOWEST = LOW[3];
const LOWER = LOW[2];

/**
 * A list panel at 320×180: the keyboard's order through what is pinned and on
 * to Expand, the focus on Expand across the boundary both ways, and the press.
 */
async function readFlowingExpand(browser: Browser, entry: (typeof FACES)[number]): Promise<void> {
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "mobile", theme: "light" }),
    viewport: NARROW,
    hasTouch: true,
    storageState: VRT_STABLE_REALMS[entry.realm].storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget(entry.target));
    const at = `${entry.target} ${LOWEST.width}×${LOWEST.height}`;
    const panel = page.getByRole("dialog");
    const pinnedSeat = panel.getByTestId("slide-over-expand");
    const flowingSeat = panel.getByTestId("slide-over-flow-expand");
    await expect(pinnedSeat).toBeVisible();
    await expect(flowingSeat).toBeHidden();
    await page.setViewportSize({ width: LOWEST.width, height: LOWEST.height });
    await expect(flowingSeat).toBeVisible();
    await expect(pinnedSeat).toBeHidden();
    await expect(panel.getByRole("link", { name: "広げる" })).toHaveCount(1); // copy-locale: ja

    // Tab from Close: the hands that can be pressed, then Expand.
    const hands = await page.evaluate(() =>
      ["panel-prev", "panel-next"].filter(
        (testId) =>
          document.querySelector<HTMLButtonElement>(`[role="dialog"] [data-testid="${testId}"]`)
            ?.disabled === false,
      ),
    );
    await panel.getByTestId("slide-over-close").focus();
    const walked: (string | null)[] = [];
    for (let step = 0; step <= hands.length; step += 1) {
      await page.keyboard.press("Tab");
      walked.push(await focusedHand(page));
    }
    expect(walked, `${at}: Tab from the close button`).toEqual([
      ...hands,
      "slide-over-flow-expand",
    ]);
    // The keyboard brought Expand into view under the pinned box.
    const landed = await readBand(page);
    if (landed.expand === null) throw new Error(`${at}: Expand is not drawn`);
    expect
      .soft(landed.expand.top, `${at}: Expand with the focus starts under the pinned box`)
      .toBeGreaterThanOrEqual(landed.band.bottom - EDGE_SLACK_PX);
    expect
      .soft(landed.expand.bottom, `${at}: Expand with the focus ends on screen`)
      .toBeLessThanOrEqual(LOWEST.height + EDGE_SLACK_PX);

    // The focus on Expand follows it across the boundary, both ways.
    await page.setViewportSize({ width: LOWER.width, height: LOWER.height });
    await expect(pinnedSeat, `${LOWER.width}×${LOWER.height}: the focus on Expand`).toBeFocused();
    await page.setViewportSize({ width: LOWEST.width, height: LOWEST.height });
    await expect(flowingSeat, `${at}: the focus on Expand`).toBeFocused();

    // Pressed, it is the same link: the subject's own page.
    const href = await flowingSeat.getAttribute("href");
    expect(href, `${at}: the expand link has somewhere to go`).toBe(
      await pinnedSeat.getAttribute("href"),
    );
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(new URL(page.url()).pathname, `${at}: the expand link opened the subject's page`).toBe(
      new URL(href ?? "", page.url()).pathname,
    );
  } finally {
    await context.close();
  }
}

for (const entry of FACES) {
  test(`${entry.target} keeps the sticky header within half the screen at 320×568, aligns the name and Close at 1280×720${entry.walks ? ", pins only actions on short screens and wraps Expand and position below the name at 320×180" : " and pins only actions on short screens"}`, async ({
    browser,
  }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) !== "light" ||
        viewportForProject(testInfo.project.name) !== "mobile",
      "Only mobile-light measures these theme-independent boxes because the context sets its own screen size",
    );
    test.setTimeout(150_000);
    await readNarrow(browser, entry);
    await readWide(browser, entry);
    if (entry.walks) await readFlowingExpand(browser, entry);
  });
}
