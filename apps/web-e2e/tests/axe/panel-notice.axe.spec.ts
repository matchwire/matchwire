import { type Browser, expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
import {
  stableScanTarget,
  themeForProject,
  viewportForProject,
  VRT_STABLE_REALMS,
} from "../../helpers/vrt-inventory";
import { vrtProjectUse } from "../../helpers/vrt-projects";
import { VRT_SCHEDULE_CANDIDACY_ID } from "../../helpers/vrt-seed";

/**
 * Where the list panel's red notices stand when its body is scrolled, read on
 * the candidate panel over the job room. A component test can say which
 * element holds a notice; only a browser can say whether the person sees it.
 *
 * At the foot of the panel a comment is typed into the team evaluation and
 * Save is pressed with the send cut off: the notice is on screen, inside the
 * pinned band and under its controls, the pressed button is still on screen
 * below the band, and what was typed is still there. Then the panel's read
 * again is cut off: its notice and its one hand are on screen, and the hand
 * reads again and the notice leaves. Back at the top, the notice that still
 * stands is above the body and covers none of it.
 *
 * The small phone's page is then turned on its side (844×390, touch) with the
 * send's notice still standing: a panel that low pins only its hands and its
 * notices (D-329), and the notice, the pressed button and the field with what
 * was typed are on one screen, the notice inside the pinned box under the
 * hands, whole and with no Details.
 *
 * A panel that is low and narrow as well (a window zoomed to 400%: 320×256,
 * 320×180) folds its notices to one line (D-358), read on the same panel
 * with both pointers. With the send's notice standing and the panel at its
 * foot, the pinned box is two thirds of the screen at most at both sizes —
 * at 320×180 it pins one row of buttons (D-385) and leaves more than one
 * control's height (44px) under it — Close is whole on screen with nothing
 * over it, the notice is one
 * line high and still says its whole sentence to a screen reader, and Details
 * is a closed disclosure inside the pinned box. A second notice changes the
 * number beside Details and not the height; its hand is not drawn and the
 * keyboard does not stop on it. Opened from the keyboard at 320×180, the
 * panel stays where it was scrolled, the focus stays on Details, the pinned box
 * ends at the screen's foot at most with Close still whole on screen. At
 * 320×256 the two opened notices reach the screen's foot: the focus arriving
 * in the body folds them — Tab on from Details, or Shift+Tab round from the
 * pinned box's first control — the control it lands on is whole between the
 * lower pinned box and the screen's foot, and the window grown to 320×568
 * leaves the focus there. A pointer's press on a button of the body, the
 * notice opened over it, arrives. Opened
 * again at 320×180, Tab
 * goes to the read-again hand, brought into view inside the notices' own
 * box; pressed, it reads again and its notice leaves, and the notice left,
 * with no control in it, is read in a window lower still (320×128), where
 * it is higher than its box with any font and takes the keyboard on its
 * box; back at 320×180, Tab on from there lands on Expand, under the name: the notice folds
 * and Expand is whole between the pinned box and the screen's foot. Folded
 * again at
 * 320×256, the keyboard's walk back finds every control of the body under
 * the lower pinned box. With the focus on Details, the window grown to 320×568
 * draws Details no more and hands the focus to Close.
 *
 * The stacked panels and the settings tabs keep the same notice in view
 * (D-334), read on one face each. The decision calendar's panel (320×568,
 * touch) is scrolled to its foot and its read again is cut off: the notice is
 * on screen inside the pinned band, under Close, with its hand; through the
 * whole scroll nothing is drawn over Expand, Close or the notice — the grid's
 * blocks pass under the band; at the top the notice covers none of the body;
 * turned on its side the notice is still inside the pinned box; made low and
 * narrow (320×256) the pinned box, which holds no hands there, is half the
 * screen at most and Details is drawn. The company's
 * settings, on the data tab (1280×720), are scrolled to the foot and their
 * reads are cut off: the notice is whole inside the tab's scrolling area, in
 * its upper half, and nothing of the body shows above it; on the security
 * tab, whose fields stand closer than the notice is high, no control the
 * keyboard walks back to is left under it, and a field in view just under it
 * does not move when typed into; at the top it covers none of the
 * body; on a screen lower than 30rem (844×390) it scrolls away with the body
 * instead, and is there again at the top.
 *
 * A panel keeps its pinned box's height clear for what the keyboard brings
 * into view (D-336). From the last control at the foot the keyboard walks
 * back with Shift+Tab until it is in the pinned box again, and every control
 * of the body it lands on that fits under the pinned box starts under it: on
 * the candidate panel before any notice and with one standing, at both
 * sizes and turned on its side, and on the calendar's panel with its notice
 * standing — and the walk goes on through the pinned box's own controls,
 * which are in view wherever the panel is scrolled: the focus moving onto
 * one moves nothing. Turned on its side, the comment field is brought right
 * under the pinned box (the window made as low as that takes) and typed
 * into: the panel does not move. What is typed is brought by its caret, so
 * this reads a clearance wider than the box by more than the caret's inset.
 *
 * Nothing is written: the send never leaves the browser. Only `mobile-light`
 * runs it, in contexts it sizes itself (a desktop window, and a small phone
 * with touch) — the boxes do not change with the theme.
 */
const SIZES = [
  { name: "1280×720", viewport: { width: 1280, height: 720 }, touch: false },
  { name: "320×568 (touch)", viewport: { width: 320, height: 568 }, touch: true },
] as const;
/** The phone on its side: the low panel the touch context is turned into at its end. */
const LOW = { width: 844, height: 390 } as const;

/** Sub-pixel slack for a box read against another box or the viewport's edge. */
const EDGE_SLACK_PX = 0.5;
const TYPED = "Unfinished comment";

interface Box {
  top: number;
  bottom: number;
}

interface NoticeReading {
  band: Box;
  next: Box;
  body: Box;
  notices: Record<string, Box | null>;
  retry: Box | null;
  save: Box;
  note: Box;
  /** The dialog's name is inside the pinned box. */
  titlePinned: boolean;
  viewportHeight: number;
  panelScrollTop: number;
}

function readNotices(page: Page): Promise<NoticeReading> {
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('[data-testid="list-detail-panel"]');
    if (panel === null) throw new Error("the list panel is not open");
    const box = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    };
    const one = (testId: string) => {
      const element = panel.querySelector(`[data-testid="${testId}"]`);
      if (element === null) throw new Error(`${testId} is not in the panel`);
      return element;
    };
    const maybe = (testId: string) => {
      const element = panel.querySelector(`[data-testid="${testId}"]`);
      return element === null ? null : box(element);
    };
    // What is pinned is read from the drawn page: the nearest box around
    // Close that the browser holds with `position: sticky` (an element that
    // draws no box holds nothing).
    let band: Element | null = one("slide-over-close");
    while (
      band !== null &&
      band !== panel &&
      !(getComputedStyle(band).position === "sticky" && band.getClientRects().length > 0)
    ) {
      band = band.parentElement;
    }
    if (band === null || band === panel) throw new Error("the panel has no pinned band");
    const title = document.getElementById(panel.getAttribute("aria-labelledby") ?? "");
    if (title === null) throw new Error("the panel has no name");
    const note = panel.querySelector('textarea[name="note"]');
    if (note === null) throw new Error("the comment field is not in the panel");
    return {
      band: box(band),
      next: box(one("panel-next")),
      body: box(one("panel-body")),
      notices: {
        "panel-send-failed": maybe("panel-send-failed"),
        "panel-read-failed": maybe("panel-read-failed"),
      },
      retry: maybe("panel-read-failed-retry"),
      save: box(one("evaluation-save")),
      note: box(note),
      titlePinned: band.contains(title),
      viewportHeight: window.innerHeight,
      panelScrollTop: panel.scrollTop,
    };
  });
}

interface WalkStop {
  /** The focus is on a control of the body, inside the pinned box, or out of the panel. */
  where: "body" | "pinned" | "out";
  name: string;
  top: number;
  height: number;
  bandBottom: number;
  viewportHeight: number;
  panelScrollTop: number;
}

/** Where the keyboard is in the panel, and where the panel is scrolled to. */
function readWalkStop(page: Page, panelTestId: string): Promise<WalkStop> {
  return page.evaluate((testId) => {
    const panel = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    if (panel === null) throw new Error(`${testId} is not open`);
    let band: Element | null = panel.querySelector('[data-testid="slide-over-close"]');
    while (
      band !== null &&
      band !== panel &&
      !(getComputedStyle(band).position === "sticky" && band.getClientRects().length > 0)
    ) {
      band = band.parentElement;
    }
    if (band === null || band === panel) throw new Error("the panel has no pinned band");
    const focused = document.activeElement;
    const inPanel = focused !== null && focused !== panel && panel.contains(focused);
    const rect = (inPanel ? focused : panel).getBoundingClientRect();
    return {
      where: !inPanel ? "out" : band.contains(focused) ? "pinned" : "body",
      name: focused?.getAttribute("data-testid") ?? focused?.tagName ?? "nothing",
      top: rect.top,
      height: rect.height,
      bandBottom: band.getBoundingClientRect().bottom,
      viewportHeight: window.innerHeight,
      panelScrollTop: panel.scrollTop,
    };
  }, panelTestId);
}

/**
 * The keyboard walks back from the panel's last control and on through its
 * pinned box. A control of the body higher than what the pinned box leaves
 * of the screen cannot be whole under it and is passed without a word. A
 * control inside the pinned box is in view wherever the panel is scrolled:
 * the focus moving onto it moves nothing.
 */
async function walkBackToBand(page: Page, panelTestId: string, at: string): Promise<void> {
  await page.getByTestId(panelTestId).evaluate((panel) => {
    panel.scrollTop = panel.scrollHeight;
    const controls = [
      ...panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((control) => control.getClientRects().length > 0);
    controls.at(-1)?.focus({ preventScroll: true });
  });
  let walked = 0;
  let pinned = 0;
  let before = await readWalkStop(page, panelTestId);
  for (let step = 0; step < 80 && before.where !== "out"; step += 1) {
    if (before.where === "body") {
      walked += 1;
      if (before.height <= before.viewportHeight - before.bandBottom) {
        expect
          .soft(before.top, `${at}: ${before.name} with the focus starts under the pinned box`)
          .toBeGreaterThanOrEqual(before.bandBottom - EDGE_SLACK_PX);
      }
    }
    await page.keyboard.press("Shift+Tab");
    const after = await readWalkStop(page, panelTestId);
    // Past the pinned box's first control the focus wraps to the body's foot.
    if (before.where === "pinned" && after.where !== "pinned") break;
    if (after.where === "pinned") {
      pinned += 1;
      expect
        .soft(
          after.panelScrollTop,
          `${at}: the focus moving onto ${after.name} in the pinned box moves nothing`,
        )
        .toBe(before.panelScrollTop);
    }
    before = after;
  }
  expect(walked, `${at}: the walk passed the body's controls`).toBeGreaterThan(1);
  expect(pinned, `${at}: the walk passed the pinned box's controls`).toBeGreaterThan(0);
  // The walk may have reached the pinned box with the panel back at its top,
  // where nothing can move: from the foot, the focus is put on each of the
  // pinned box's controls in turn.
  const moved = await page.getByTestId(panelTestId).evaluate((panel) => {
    let band: Element | null = panel.querySelector('[data-testid="slide-over-close"]');
    while (
      band !== null &&
      band !== panel &&
      !(getComputedStyle(band).position === "sticky" && band.getClientRects().length > 0)
    ) {
      band = band.parentElement;
    }
    if (band === null || band === panel) throw new Error("the panel has no pinned band");
    const controls = [
      ...band.querySelectorAll<HTMLElement>("a[href], button:not([disabled])"),
    ].filter((control) => control.getClientRects().length > 0);
    const names: string[] = [];
    for (const control of controls) {
      panel.scrollTop = panel.scrollHeight;
      const foot = panel.scrollTop;
      control.focus();
      if (foot === 0 || panel.scrollTop !== foot) {
        names.push(
          `${control.getAttribute("data-testid") ?? control.tagName} ${foot}→${panel.scrollTop}`,
        );
      }
    }
    return { controls: controls.length, names };
  });
  expect(moved.controls, `${at}: the pinned box holds controls`).toBeGreaterThan(0);
  expect
    .soft(moved.names, `${at}: from the foot, the focus on a pinned control moves nothing`)
    .toEqual([]);
}

/** A window zoomed to 400%: the low and narrow panels that fold their notices. */
const FOLDED = [
  { width: 320, height: 256, share: 2 / 3 },
  { width: 320, height: 180, share: 2 / 3 },
] as const;
/** Lower than any stop above: one opened notice is higher than what the buttons leave of it. */
const LOWER_STILL = { width: 320, height: 128 } as const;
/** The height one control needs under a finger: what a folded panel leaves under its pinned box, at least. */
const CONTROL_PX = 44;

interface FoldedReading {
  band: Box;
  close: Box;
  /** Something else is drawn over Close's centre. */
  closeCovered: boolean;
  /** The first notice's sentence: its box, one line's height, and whether it is cut. */
  sentence: { height: number; line: number; cut: boolean };
  /** Details, when it draws a box. */
  toggle: { expanded: string | null; pinned: boolean; more: string | null } | null;
  /** The box the notices stand in. */
  list: Box;
  retry: Box | null;
  focused: string;
  viewportHeight: number;
  panelScrollTop: number;
}

/** The panel's pinned box and its notices' seat, as drawn where the panel is scrolled. */
function readFolded(page: Page, panelTestId: string): Promise<FoldedReading> {
  return page.evaluate((testId) => {
    const panel = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    if (panel === null) throw new Error(`${testId} is not open`);
    const box = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    };
    const close = panel.querySelector<HTMLElement>('[data-testid="slide-over-close"]');
    if (close === null) throw new Error("the panel has no Close");
    let band: Element | null = close;
    while (
      band !== null &&
      band !== panel &&
      !(getComputedStyle(band).position === "sticky" && band.getClientRects().length > 0)
    ) {
      band = band.parentElement;
    }
    if (band === null || band === panel) throw new Error("the panel has no pinned band");
    const seat = panel.querySelector<HTMLElement>('[data-testid="slide-over-notice"]');
    const first = seat?.querySelector<HTMLElement>('[role="alert"]') ?? null;
    const sentence = first?.querySelector<HTMLElement>(":scope > div") ?? null;
    const list = first?.parentElement ?? null;
    if (seat === null || sentence === null || list === null) {
      throw new Error("no notice stands in the pinned box");
    }
    const toggle = seat.querySelector<HTMLElement>('[data-testid="slide-over-notice-toggle"]');
    const more = seat.querySelector<HTMLElement>('[data-testid="slide-over-notice-more"]');
    const retry = seat.querySelector<HTMLElement>('[data-testid$="read-failed-retry"]');
    const closeRect = close.getBoundingClientRect();
    const hit = document.elementFromPoint(
      closeRect.left + closeRect.width / 2,
      closeRect.top + closeRect.height / 2,
    );
    const focused = document.activeElement;
    return {
      band: box(band),
      close: box(close),
      closeCovered: hit === null || !close.contains(hit),
      sentence: {
        height: sentence.getBoundingClientRect().height,
        line: Number.parseFloat(getComputedStyle(sentence).lineHeight),
        cut: sentence.scrollWidth > sentence.clientWidth,
      },
      toggle:
        toggle === null || toggle.getClientRects().length === 0
          ? null
          : {
              expanded: toggle.getAttribute("aria-expanded"),
              pinned: band.contains(toggle),
              more: more?.textContent ?? null,
            },
      list: box(list),
      retry: retry === null || retry.getClientRects().length === 0 ? null : box(retry),
      focused: focused?.getAttribute("data-testid") ?? focused?.tagName ?? "nothing",
      viewportHeight: window.innerHeight,
      panelScrollTop: panel.scrollTop,
    };
  }, panelTestId);
}

/** Close is whole on screen and nothing is drawn over it. */
function expectCloseOnScreen(reading: FoldedReading, at: string): void {
  expect
    .soft(reading.close.top, `${at}: Close starts on screen`)
    .toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
  expect
    .soft(reading.close.bottom, `${at}: Close ends on screen`)
    .toBeLessThanOrEqual(reading.viewportHeight + EDGE_SLACK_PX);
  expect.soft(reading.closeCovered, `${at}: nothing is drawn over the close button`).toBe(false);
}

const isPanelRead = (url: URL) => url.searchParams.get("_panel") === "1";
const isSend = (method: string, url: URL) => method !== "GET" && url.pathname.endsWith(".data");

async function readAt(browser: Browser, size: (typeof SIZES)[number]): Promise<void> {
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: size.touch ? "mobile" : "desktop", theme: "light" }),
    viewport: size.viewport,
    hasTouch: size.touch,
    storageState: VRT_STABLE_REALMS.find.storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  const at = size.name;
  try {
    let sends = 0;
    let cutRead = false;
    await page.route(
      (url) => url.pathname.endsWith(".data"),
      async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (isSend(request.method(), url)) {
          sends += 1;
          await route.abort("failed");
        } else if (cutRead && isPanelRead(url)) {
          await route.abort("failed");
        } else {
          await route.continue();
        }
      },
    );
    await openStableTarget(page, "light", stableScanTarget("find-job-room-panel"));
    const panel = page.getByTestId("list-detail-panel");
    const save = panel.getByTestId("evaluation-save");
    const note = panel.locator('textarea[name="note"]');
    const sendFailed = panel.getByTestId("panel-send-failed");
    const readFailed = panel.getByTestId("panel-read-failed");

    // Before any notice the band is already pinned over the body.
    await walkBackToBand(page, "list-detail-panel", `${at}, before any notice`);

    // At the foot of the panel: type, press Save, and the send is cut off.
    await save.scrollIntoViewIfNeeded();
    await note.fill(TYPED);
    await save.click();
    await expect(sendFailed).toBeVisible();
    await expect(sendFailed).toHaveAttribute("role", "alert");
    await expect(save).toBeEnabled();
    expect(sends).toBe(1);
    const sent = await readNotices(page);
    const sentNotice = sent.notices["panel-send-failed"];
    if (sentNotice == null) throw new Error("the send-failed notice has no box");
    expect(sent.panelScrollTop, `${at}: the panel is scrolled`).toBeGreaterThan(0);
    expect
      .soft(Math.abs(sent.band.top), `${at}: the band is pinned at the top`)
      .toBeLessThanOrEqual(EDGE_SLACK_PX);
    expect
      .soft(sentNotice.top, `${at}: the notice is under the band's controls`)
      .toBeGreaterThanOrEqual(sent.next.bottom - EDGE_SLACK_PX);
    expect
      .soft(sentNotice.bottom, `${at}: the notice is inside the pinned band`)
      .toBeLessThanOrEqual(sent.band.bottom + EDGE_SLACK_PX);
    expect
      .soft(sent.band.bottom, `${at}: the pinned band ends on screen`)
      .toBeLessThanOrEqual(sent.viewportHeight + EDGE_SLACK_PX);
    expect
      .soft(sent.save.top, `${at}: the pressed button is below the pinned band`)
      .toBeGreaterThanOrEqual(sent.band.bottom - EDGE_SLACK_PX);
    expect
      .soft(sent.save.bottom, `${at}: the pressed button is on screen`)
      .toBeLessThanOrEqual(sent.viewportHeight + EDGE_SLACK_PX);
    await expect(note).toHaveValue(TYPED);

    // The panel's read again is cut off too: its notice and its hand are on screen.
    cutRead = true;
    await page.evaluate(() => {
      (
        window as unknown as { __reactRouterDataRouter: { revalidate(): void } }
      ).__reactRouterDataRouter.revalidate();
    });
    await expect(readFailed).toBeVisible();
    const reread = await readNotices(page);
    const rereadNotice = reread.notices["panel-read-failed"];
    if (rereadNotice == null || reread.retry === null) {
      throw new Error("the read-failed notice has no box");
    }
    expect
      .soft(rereadNotice.top, `${at}: the read-failed notice is under the band's controls`)
      .toBeGreaterThanOrEqual(reread.next.bottom - EDGE_SLACK_PX);
    expect
      .soft(rereadNotice.bottom, `${at}: the read-failed notice is inside the pinned band`)
      .toBeLessThanOrEqual(reread.band.bottom + EDGE_SLACK_PX);
    expect
      .soft(reread.retry.bottom, `${at}: the read-again hand is on screen`)
      .toBeLessThanOrEqual(reread.viewportHeight + EDGE_SLACK_PX);
    await expect(note).toHaveValue(TYPED);

    // The line is back for reads: the hand reads again and its notice leaves.
    cutRead = false;
    await panel.getByTestId("panel-read-failed-retry").click();
    await expect(readFailed).toHaveCount(0);
    await expect(sendFailed).toBeVisible();
    await expect(note).toHaveValue(TYPED);

    await walkBackToBand(page, "list-detail-panel", `${at}, a notice standing`);

    // Back at the top the standing notice is above the body and covers none of it.
    await panel.evaluate((element) => {
      element.scrollTop = 0;
    });
    const top = await readNotices(page);
    const topNotice = top.notices["panel-send-failed"];
    if (topNotice == null) throw new Error("the send-failed notice has no box");
    expect(top.panelScrollTop).toBe(0);
    expect
      .soft(top.body.top, `${at}: at the top the body starts under the notice`)
      .toBeGreaterThanOrEqual(topNotice.bottom - EDGE_SLACK_PX);
    expect
      .soft(top.body.top, `${at}: at the top the body starts under the pinned band`)
      .toBeGreaterThanOrEqual(top.band.bottom - EDGE_SLACK_PX);
    expect(top.titlePinned, `${at}: the name is inside the pinned band`).toBe(true);
    expect(sends).toBe(1);

    // A window zoomed to 400%, the send's notice still standing: a low and
    // narrow panel folds its notices to one line.
    const toggle = panel.getByTestId("slide-over-notice-toggle");
    const retry = panel.getByTestId("panel-read-failed-retry");
    const toFoot = () =>
      panel.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
    await expect(toggle, `${at}: Details is not drawn`).toBeHidden();
    const whole = await sendFailed.textContent();
    const foldedHeights: number[] = [];
    for (const folded of FOLDED) {
      const foldedAt = `${folded.width}×${folded.height} (${size.touch ? "touch" : "mouse"})`;
      await page.setViewportSize({ width: folded.width, height: folded.height });
      await expect(toggle).toBeVisible();
      await toFoot();
      const one = await readFolded(page, "list-detail-panel");
      foldedHeights.push(one.band.bottom - one.band.top);
      expect(one.viewportHeight).toBe(folded.height);
      expect(one.panelScrollTop, `${foldedAt}: the panel is scrolled`).toBeGreaterThan(0);
      expect
        .soft(
          one.band.bottom - one.band.top,
          `${foldedAt}: the pinned box leaves the screen its share`,
        )
        .toBeLessThanOrEqual(folded.height * folded.share + EDGE_SLACK_PX);
      expect
        .soft(folded.height - one.band.bottom, `${foldedAt}: what is left under the pinned box`)
        .toBeGreaterThan(CONTROL_PX);
      expectCloseOnScreen(one, foldedAt);
      expect
        .soft(one.sentence.height, `${foldedAt}: the notice is one line high`)
        .toBeLessThanOrEqual(one.sentence.line + EDGE_SLACK_PX);
      expect.soft(one.sentence.cut, `${foldedAt}: the sentence is cut on its one line`).toBe(true);
      expect
        .soft(await sendFailed.textContent(), `${foldedAt}: the notice says its whole sentence`)
        .toBe(whole);
      await expect(sendFailed).toHaveAttribute("role", "alert");
      expect
        .soft(one.toggle, `${foldedAt}: Details is a closed disclosure in the pinned box`)
        .toEqual({
          expanded: "false",
          pinned: true,
          more: null,
        });
    }

    // The read again is cut off too: two notices, one line, the same height.
    cutRead = true;
    await page.evaluate(() => {
      (
        window as unknown as { __reactRouterDataRouter: { revalidate(): void } }
      ).__reactRouterDataRouter.revalidate();
    });
    await expect(readFailed).toBeAttached();
    await expect(panel.getByTestId("slide-over-notice-more")).toBeVisible();
    const lowest = FOLDED[1];
    const lowestAt = `${lowest.width}×${lowest.height} (${size.touch ? "touch" : "mouse"})`;
    await toFoot();
    const two = await readFolded(page, "list-detail-panel");
    expect
      .soft(
        Math.abs(two.band.bottom - two.band.top - (foldedHeights[1] ?? 0)),
        `${lowestAt}: a second notice adds no height`,
      )
      .toBeLessThanOrEqual(EDGE_SLACK_PX);
    // Clipped, never taken out of the page: what draws no box is not announced.
    expect
      .soft(
        await readFailed.evaluate((notice) => notice.getClientRects().length),
        `${lowestAt}: the second notice still draws a box`,
      )
      .toBeGreaterThan(0);
    expect.soft(two.toggle?.expanded, `${lowestAt}: a second notice enters folded`).toBe("false");
    expect.soft(two.toggle?.more, `${lowestAt}: the toggle says how many more`).toBe("(+1)");
    expect.soft(two.retry, `${lowestAt}: the read-again hand is not drawn`).toBeNull();
    await expect(readFailed).toHaveAttribute("role", "alert");
    await toggle.focus();
    await page.keyboard.press("Tab");
    expect
      .soft(
        (await readWalkStop(page, "list-detail-panel")).where,
        `${lowestAt}: Tab from Details passes the hand that is not drawn`,
      )
      .not.toBe("pinned");

    // Opened from the keyboard: whole notices in what is left of the screen.
    await toFoot();
    await toggle.focus();
    const before = await readNotices(page);
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(retry).toBeVisible();
    const opened = await readFolded(page, "list-detail-panel");
    expect
      .soft(opened.focused, `${lowestAt}: the focus stays on Details`)
      .toBe("slide-over-notice-toggle");
    // The pinned box grew over the body; what was read under it stands where
    // it stood, to the pixel the browser rounds a scroll position to.
    expect
      .soft(
        Math.abs((await readNotices(page)).save.top - before.save.top),
        `${lowestAt}: opening moves nothing of the body on screen`,
      )
      .toBeLessThanOrEqual(1);
    expect.soft(opened.sentence.cut, `${lowestAt}: opened, the sentence is whole`).toBe(false);
    expect
      .soft(opened.sentence.height, `${lowestAt}: opened, the sentence wraps`)
      .toBeGreaterThan(opened.sentence.line + EDGE_SLACK_PX);
    expect
      .soft(opened.band.bottom, `${lowestAt}: opened, the pinned box ends on screen`)
      .toBeLessThanOrEqual(opened.viewportHeight + EDGE_SLACK_PX);
    await toFoot();
    expectCloseOnScreen(await readFolded(page, "list-detail-panel"), `${lowestAt}, opened`);
    // Opened at 320×256 the two notices reach the screen's foot. The focus
    // leaving the pinned box for the body folds them, and the control it
    // lands on starts under the lower box.
    await page.setViewportSize({ width: FOLDED[0].width, height: FOLDED[0].height });
    const leavingAt = `${FOLDED[0].width}×${FOLDED[0].height} (${size.touch ? "touch" : "mouse"})`;
    await toFoot();
    await toggle.focus();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect
      .soft(
        (await readFolded(page, "list-detail-panel")).band.bottom,
        `${leavingAt}: opened, the pinned box reaches the screen's foot`,
      )
      .toBeGreaterThanOrEqual(FOLDED[0].height - 1);
    const landInBody = async (key: "Tab" | "Shift+Tab", how: string) => {
      let stop = await readWalkStop(page, "list-detail-panel");
      for (let step = 0; step < 8 && stop.where !== "body"; step += 1) {
        await page.keyboard.press(key);
        stop = await readWalkStop(page, "list-detail-panel");
      }
      expect(stop.where, `${leavingAt}: ${how} arrived in the body`).toBe("body");
      await expect(
        toggle,
        `${leavingAt}: the focus arriving in the body by ${how} folds the notices`,
      ).toHaveAttribute("aria-expanded", "false");
      // The control is brought into view once the fold has settled.
      await expect(async () => {
        const landed = await readWalkStop(page, "list-detail-panel");
        expect(landed.where).toBe("body");
        expect(landed.height).toBeLessThanOrEqual(landed.viewportHeight - landed.bandBottom);
        expect(
          landed.top,
          `${leavingAt}: by ${how}, ${landed.name} starts under the pinned box`,
        ).toBeGreaterThanOrEqual(landed.bandBottom - EDGE_SLACK_PX);
        expect(
          landed.top + landed.height,
          `${leavingAt}: by ${how}, ${landed.name} ends on screen`,
        ).toBeLessThanOrEqual(landed.viewportHeight + EDGE_SLACK_PX);
      }).toPass({ timeout: 3_000 });
    };
    await landInBody("Tab", "Tab on from Details");
    // The focus is the body's now: Details leaving the page does not take it.
    await page.evaluate(() => document.activeElement?.setAttribute("data-landed", ""));
    await page.setViewportSize(PHONE);
    await expect(toggle).toBeHidden();
    // A focus wrongly handed to Close would move a frame after Details left.
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    expect
      .soft(
        await page.evaluate(() => document.activeElement?.hasAttribute("data-landed") === true),
        `${PHONE.width}×${PHONE.height}: the focus stays where the keyboard put it`,
      )
      .toBe(true);
    // Round the other way: Shift+Tab back through the pinned box's own
    // controls keeps the notices open, and past the first of them the focus
    // wraps to the body's foot.
    await page.setViewportSize({ width: FOLDED[0].width, height: FOLDED[0].height });
    await toFoot();
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Shift+Tab");
    expect((await readWalkStop(page, "list-detail-panel")).where).toBe("pinned");
    await expect(
      toggle,
      `${leavingAt}: the focus inside the pinned box keeps them open`,
    ).toHaveAttribute("aria-expanded", "true");
    await landInBody("Shift+Tab", "Shift+Tab round from the pinned box");
    // Opened again at 320×180, from the keyboard.
    await page.setViewportSize({ width: lowest.width, height: lowest.height });
    await toFoot();
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    const onRetry = await readFolded(page, "list-detail-panel");
    expect
      .soft(onRetry.focused, `${lowestAt}: Tab from Details goes to the read-again hand`)
      .toBe("panel-read-failed-retry");
    if (onRetry.retry === null) throw new Error("the read-again hand has no box");
    // The hand may be higher than what is left of a screen this low: its middle is read.
    const middle = (onRetry.retry.top + onRetry.retry.bottom) / 2;
    expect
      .soft(middle, `${lowestAt}: the hand is brought into the notices' box`)
      .toBeGreaterThanOrEqual(onRetry.list.top);
    expect
      .soft(middle, `${lowestAt}: the hand is brought into the notices' box`)
      .toBeLessThanOrEqual(Math.min(onRetry.list.bottom, onRetry.viewportHeight));
    expect
      .soft(
        await retry.evaluate((hand) => {
          const rect = hand.getBoundingClientRect();
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          return hit !== null && hand.contains(hit);
        }),
        `${lowestAt}: nothing is drawn over the hand`,
      )
      .toBe(true);
    cutRead = false;
    await page.keyboard.press("Enter");
    await expect(readFailed).toHaveCount(0);
    await expect(sendFailed).toBeVisible();
    await expect(toggle, `${lowestAt}: the notices stay open while one stands`).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(note).toHaveValue(TYPED);
    // The notice left standing holds no control. One row of buttons leaves it
    // room to stand whole at this height; in a window lower still it is
    // higher than its box, and the box itself takes the keyboard, so its end
    // can be read without a pointer.
    await page.setViewportSize(LOWER_STILL);
    // The box learns that it scrolls a frame after the window changed.
    await expect(sendFailed.locator("xpath=..")).toHaveAttribute("tabindex", "0");
    await toggle.focus();
    await page.keyboard.press("Tab");
    expect
      .soft(
        await sendFailed.evaluate((notice) => {
          const box = notice.parentElement;
          return {
            scrolls: box !== null && box.scrollHeight > box.clientHeight,
            focused: document.activeElement === box,
            stop: box?.getAttribute("tabindex") ?? null,
          };
        }),
        `${LOWER_STILL.width}×${LOWER_STILL.height}: notices higher than their box take the keyboard`,
      )
      .toEqual({ scrolls: true, focused: true, stop: "0" });
    await page.setViewportSize({ width: lowest.width, height: lowest.height });
    // Whether the notice still scrolls at this height turns on the font. The
    // box holds the focus, so it stays a Tab stop either way, and two frames
    // give a lost focus the time to show. From Details, Tab stops on the box
    // once more where it scrolls or has not yet drawn that it stopped.
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    expect
      .soft(
        await sendFailed.evaluate((notice) => document.activeElement === notice.parentElement),
        `${lowestAt}: the notices' box keeps the focus when the window grows`,
      )
      .toBe(true);
    await toggle.focus();
    // On from the notices the keyboard lands on Expand, which stands under the
    // name at this height: the notices fold, and it is whole under the lower box.
    await page.keyboard.press("Tab");
    if ((await readWalkStop(page, "list-detail-panel")).where === "pinned") {
      await page.keyboard.press("Tab");
    }
    await expect(panel.getByTestId("slide-over-flow-expand")).toBeFocused();
    await expect(
      toggle,
      `${lowestAt}: the focus arriving on Expand folds the notices`,
    ).toHaveAttribute("aria-expanded", "false");
    await expect(async () => {
      const landed = await readWalkStop(page, "list-detail-panel");
      expect(landed.name).toBe("slide-over-flow-expand");
      expect(landed.top, `${lowestAt}: Expand starts under the pinned box`).toBeGreaterThanOrEqual(
        landed.bandBottom - EDGE_SLACK_PX,
      );
      expect(landed.top + landed.height, `${lowestAt}: Expand ends on screen`).toBeLessThanOrEqual(
        landed.viewportHeight + EDGE_SLACK_PX,
      );
    }).toPass({ timeout: 3_000 });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    // A pointer's press on a button of the body, the notice opened over it:
    // the press arrives — the send leaves and is cut off again. (What the
    // page does with the focus after the press may fold the notice.)
    await page.setViewportSize({ width: FOLDED[0].width, height: FOLDED[0].height });
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await toFoot();
    await save.click();
    await expect.poll(() => sends, `${leavingAt}: the pressed save sent`).toBe(2);
    await expect(sendFailed).toBeVisible();
    await expect(note).toHaveValue(TYPED);

    // Folded again: the keyboard's walk back clears the lower pinned box.
    await expect(save).toBeEnabled();
    if ((await toggle.getAttribute("aria-expanded")) === "true") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await walkBackToBand(
      page,
      "list-detail-panel",
      `${FOLDED[0].width}×${FOLDED[0].height} (${size.touch ? "touch" : "mouse"}), folded`,
    );

    // The window grown out of the folded shape under a focused Details: Close takes the focus.
    await toggle.focus();
    await page.setViewportSize(PHONE);
    await expect(toggle, `${PHONE.width}×${PHONE.height}: Details is not drawn`).toBeHidden();
    await expect(panel.getByTestId("slide-over-close")).toBeFocused();
    await expect(sendFailed).toBeVisible();
    await page.setViewportSize(size.viewport);
    expect(sends).toBe(2);

    // The phone turned on its side, the notice still standing: a low panel
    // pins its hands and its notices, and the three are on one screen.
    if (size.touch) {
      await page.setViewportSize(LOW);
      await save.scrollIntoViewIfNeeded();
      await expect(sendFailed).toBeVisible();
      await expect(toggle, `${LOW.width}×${LOW.height}: Details is not drawn`).toBeHidden();
      const low = await readNotices(page);
      const lowNotice = low.notices["panel-send-failed"];
      if (lowNotice == null) throw new Error("the send-failed notice has no box");
      const lowAt = `${LOW.width}×${LOW.height} (touch)`;
      expect(low.viewportHeight).toBe(LOW.height);
      expect(low.panelScrollTop, `${lowAt}: the panel is scrolled`).toBeGreaterThan(0);
      expect(low.titlePinned, `${lowAt}: the name is inside the pinned box`).toBe(false);
      expect
        .soft(Math.abs(low.band.top), `${lowAt}: the pinned box is at the top`)
        .toBeLessThanOrEqual(EDGE_SLACK_PX);
      expect
        .soft(lowNotice.top, `${lowAt}: the notice is under the hands`)
        .toBeGreaterThanOrEqual(low.next.bottom - EDGE_SLACK_PX);
      expect
        .soft(lowNotice.bottom, `${lowAt}: the notice is inside the pinned box`)
        .toBeLessThanOrEqual(low.band.bottom + EDGE_SLACK_PX);
      for (const [name, held] of [
        ["the field with what was typed", low.note],
        ["the pressed button", low.save],
      ] as const) {
        expect
          .soft(held.top, `${lowAt}: ${name} is below the pinned box`)
          .toBeGreaterThanOrEqual(low.band.bottom - EDGE_SLACK_PX);
        expect
          .soft(held.bottom, `${lowAt}: ${name} is on screen`)
          .toBeLessThanOrEqual(low.viewportHeight + EDGE_SLACK_PX);
      }
      await expect(note).toHaveValue(TYPED);
      await walkBackToBand(page, "list-detail-panel", lowAt);

      // The comment field right under the pinned box, in view: typed into,
      // the panel stays where it is. The window is made as low as it takes
      // to bring the field there — it stands near the foot, and the panel
      // ends under it.
      await toFoot();
      const footed = await readNotices(page);
      const spare = Math.floor(footed.note.top - footed.band.bottom) - 4;
      await page.setViewportSize({ width: LOW.width, height: LOW.height - Math.max(spare, 0) });
      await toFoot();
      await note.evaluate((field) => field.focus({ preventScroll: true }));
      const under = await readNotices(page);
      expect(under.panelScrollTop, `${lowAt}: the panel is scrolled`).toBeGreaterThan(0);
      expect(
        under.note.top - under.band.bottom,
        `${lowAt}: the comment field starts under the pinned box`,
      ).toBeGreaterThanOrEqual(-EDGE_SLACK_PX);
      expect(
        under.note.top - under.band.bottom,
        `${lowAt}: the comment field stands right under the pinned box`,
      ).toBeLessThanOrEqual(8);
      await page.keyboard.type("a");
      await expect(note).toHaveValue(`${TYPED}a`);
      await page.keyboard.press("Backspace");
      await expect(note).toHaveValue(TYPED);
      expect(
        (await readNotices(page)).panelScrollTop,
        `${lowAt}: typing into a field in view moves nothing`,
      ).toBe(under.panelScrollTop);
      await page.setViewportSize(LOW);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      expect(sends).toBe(2);
    }
  } finally {
    await context.close();
  }
}

const PHONE = { width: 320, height: 568 } as const;
const DESKTOP = { width: 1280, height: 720 } as const;

function revalidateRoutes(page: Page): Promise<void> {
  return page.evaluate(() => {
    (
      window as unknown as { __reactRouterDataRouter: { revalidate(): void } }
    ).__reactRouterDataRouter.revalidate();
  });
}

interface StackedReading {
  band: Box;
  close: Box;
  notice: Box | null;
  retry: Box | null;
  /** The body's first row: the agreed slot's line. */
  first: Box;
  titlePinned: boolean;
  viewportHeight: number;
  panelScrollTop: number;
}

function readStackedPanel(page: Page): Promise<StackedReading> {
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('[data-testid="decision-calendar-panel"]');
    if (panel === null) throw new Error("the calendar panel is not open");
    const box = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    };
    const one = (testId: string) => {
      const element = panel.querySelector(`[data-testid="${testId}"]`);
      if (element === null) throw new Error(`${testId} is not in the panel`);
      return element;
    };
    const maybe = (testId: string) => {
      const element = panel.querySelector(`[data-testid="${testId}"]`);
      return element === null ? null : box(element);
    };
    let band: Element | null = one("slide-over-close");
    while (
      band !== null &&
      band !== panel &&
      !(getComputedStyle(band).position === "sticky" && band.getClientRects().length > 0)
    ) {
      band = band.parentElement;
    }
    if (band === null || band === panel) throw new Error("the panel has no pinned band");
    const title = document.getElementById(panel.getAttribute("aria-labelledby") ?? "");
    if (title === null) throw new Error("the panel has no name");
    return {
      band: box(band),
      close: box(one("slide-over-close")),
      notice: maybe("decision-calendar-read-failed"),
      retry: maybe("decision-calendar-read-failed-retry"),
      first: box(one("decision-calendar-agreed")),
      titlePinned: band.contains(title),
      viewportHeight: window.innerHeight,
      panelScrollTop: panel.scrollTop,
    };
  });
}

/**
 * The panel scrolled from its top to its foot: at every stop, which of the
 * named boxes has something else drawn over its centre. Empty when nothing
 * ever is.
 */
function coveredThroughScroll(page: Page, testIds: readonly string[]): Promise<string[]> {
  return page.evaluate((ids) => {
    const panel = document.querySelector<HTMLElement>('[data-testid="decision-calendar-panel"]');
    if (panel === null) throw new Error("the calendar panel is not open");
    const foot = panel.scrollHeight - panel.clientHeight;
    const covered: string[] = [];
    for (let top = 0; top <= foot; top += 4) {
      panel.scrollTop = top;
      for (const id of ids) {
        const element = panel.querySelector<HTMLElement>(`[data-testid="${id}"]`);
        if (element === null) throw new Error(`${id} is not in the panel`);
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        if (hit === null || !element.contains(hit)) covered.push(`${id} at ${top}`);
      }
    }
    return covered;
  }, testIds);
}

async function readStackedCalendar(browser: Browser): Promise<void> {
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "mobile", theme: "light" }),
    viewport: PHONE,
    hasTouch: true,
    storageState: VRT_STABLE_REALMS.staff.storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  const at = `${PHONE.width}×${PHONE.height} (touch)`;
  try {
    let cutRead = false;
    await page.route(
      (url) => url.pathname === "/org/calendar/window.data",
      async (route) => {
        if (cutRead) await route.abort("failed");
        else await route.continue();
      },
    );
    await openStableTarget(page, "light", stableScanTarget("staff-decisions"));
    await page
      .getByTestId(`decision-card-schedule-${VRT_SCHEDULE_CANDIDACY_ID}`)
      .getByTestId("decision-open")
      .click();
    const panel = page.getByTestId("decision-calendar-panel");
    await expect(page.getByTestId("decision-calendar-body")).toHaveAttribute("aria-busy", "false");
    await expect(panel.locator('[data-testid^="availability-highlight-"]')).toHaveCount(1);
    const readFailed = panel.getByTestId("decision-calendar-read-failed");
    const toFoot = () =>
      panel.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });

    // Before any notice: the grid's blocks pass under Expand and Close.
    expect(
      await coveredThroughScroll(page, ["slide-over-expand", "slide-over-close"]),
      `${at}: nothing is drawn over the band's buttons`,
    ).toEqual([]);

    // At the foot the panel's read again is cut off.
    await toFoot();
    cutRead = true;
    await revalidateRoutes(page);
    await expect(readFailed).toBeVisible();
    await expect(readFailed).toHaveAttribute("role", "alert");
    const foot = await readStackedPanel(page);
    if (foot.notice === null || foot.retry === null) {
      throw new Error("the read-failed notice has no box");
    }
    expect(foot.panelScrollTop, `${at}: the panel is scrolled`).toBeGreaterThan(0);
    expect
      .soft(Math.abs(foot.band.top), `${at}: the band is pinned at the top`)
      .toBeLessThanOrEqual(EDGE_SLACK_PX);
    expect
      .soft(foot.notice.top, `${at}: the notice is under Close`)
      .toBeGreaterThanOrEqual(foot.close.bottom - EDGE_SLACK_PX);
    expect
      .soft(foot.notice.bottom, `${at}: the notice is inside the pinned band`)
      .toBeLessThanOrEqual(foot.band.bottom + EDGE_SLACK_PX);
    expect
      .soft(foot.retry.bottom, `${at}: the read-again hand is on screen`)
      .toBeLessThanOrEqual(foot.viewportHeight + EDGE_SLACK_PX);
    expect
      .soft(
        await coveredThroughScroll(page, [
          "slide-over-expand",
          "slide-over-close",
          "decision-calendar-read-failed",
        ]),
        `${at}: nothing is drawn over the band's buttons or the notice`,
      )
      .toEqual([]);

    await walkBackToBand(page, "decision-calendar-panel", at);

    // Back at the top the notice is above the body and covers none of it.
    await panel.evaluate((element) => {
      element.scrollTop = 0;
    });
    const top = await readStackedPanel(page);
    if (top.notice === null) throw new Error("the read-failed notice has no box");
    expect(top.panelScrollTop).toBe(0);
    expect
      .soft(top.first.top, `${at}: at the top the body starts under the notice`)
      .toBeGreaterThanOrEqual(top.notice.bottom - EDGE_SLACK_PX);

    // Turned on its side: a low panel still pins the notice, under its buttons.
    await page.setViewportSize(LOW);
    await toFoot();
    const low = await readStackedPanel(page);
    if (low.notice === null) throw new Error("the read-failed notice has no box");
    const lowAt = `${LOW.width}×${LOW.height} (touch)`;
    expect(low.viewportHeight).toBe(LOW.height);
    expect(low.panelScrollTop, `${lowAt}: the panel is scrolled`).toBeGreaterThan(0);
    expect(low.titlePinned, `${lowAt}: the name is inside the pinned box`).toBe(false);
    expect
      .soft(Math.abs(low.band.top), `${lowAt}: the pinned box is at the top`)
      .toBeLessThanOrEqual(EDGE_SLACK_PX);
    expect
      .soft(low.notice.top, `${lowAt}: the notice is under Close`)
      .toBeGreaterThanOrEqual(low.close.bottom - EDGE_SLACK_PX);
    expect
      .soft(low.notice.bottom, `${lowAt}: the notice is inside the pinned box`)
      .toBeLessThanOrEqual(low.band.bottom + EDGE_SLACK_PX);

    // Low and narrow: the notice folds here too, in a pinned box with no hands.
    const folded = FOLDED[0];
    const foldedAt = `${folded.width}×${folded.height} (touch)`;
    await page.setViewportSize({ width: folded.width, height: folded.height });
    await expect(panel.getByTestId("slide-over-notice-toggle")).toBeVisible();
    await toFoot();
    const narrow = await readFolded(page, "decision-calendar-panel");
    expect(narrow.viewportHeight).toBe(folded.height);
    expect(narrow.panelScrollTop, `${foldedAt}: the panel is scrolled`).toBeGreaterThan(0);
    expect
      .soft(narrow.band.bottom - narrow.band.top, `${foldedAt}: the pinned box is half the screen`)
      .toBeLessThanOrEqual(folded.height / 2 + EDGE_SLACK_PX);
    expect.soft(narrow.toggle?.expanded, `${foldedAt}: the toggle is drawn, closed`).toBe("false");
    expect.soft(narrow.retry, `${foldedAt}: the read-again hand is not drawn`).toBeNull();
    expectCloseOnScreen(narrow, foldedAt);

    // The line is back: from the foot the hand reads again and the notice leaves.
    await page.setViewportSize(PHONE);
    await expect(panel.getByTestId("slide-over-notice-toggle")).toBeHidden();
    await toFoot();
    cutRead = false;
    await panel.getByTestId("decision-calendar-read-failed-retry").click();
    await expect(readFailed).toHaveCount(0);
    await expect(panel.locator('[data-testid^="availability-highlight-"]')).toHaveCount(1);
  } finally {
    await context.close();
  }
}

interface TabReading {
  /** The tab's scrolling area. */
  area: Box;
  /** The pinned box around the notice, or null when nothing holds it. */
  seat: Box | null;
  notice: Box;
  retry: Box;
  /** The tab body's first heading. */
  heading: Box;
  /** The notice itself is what is drawn at its centre. */
  noticeOnTop: boolean;
  viewportHeight: number;
  areaScrollTop: number;
}

type SettingsTab = "data" | "security";

const tabArea = (tab: SettingsTab) =>
  `[role="tabpanel"]:has(> [data-testid="settings-tab-panel-${tab}"])`;

function readTab(page: Page, tab: SettingsTab): Promise<TabReading> {
  return page.evaluate(
    ({ areaSelector, tab }) => {
      const area = document.querySelector<HTMLElement>(areaSelector);
      if (area === null) throw new Error(`the ${tab} tab is not open`);
      const box = (element: Element) => {
        const rect = element.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      };
      const notice = area.querySelector<HTMLElement>(`[data-testid="settings-read-failed-${tab}"]`);
      const retry = area.querySelector(`[data-testid="settings-read-failed-${tab}-retry"]`);
      const heading = area.querySelector("h2");
      if (notice === null || retry === null || heading === null) {
        throw new Error(`the ${tab} tab has no notice over its body`);
      }
      // What holds the notice is read from the drawn page: a box around it the
      // browser was given a sticky offset for.
      let seat: Element | null = notice;
      while (
        seat !== null &&
        seat !== area &&
        !(getComputedStyle(seat).position === "sticky" && getComputedStyle(seat).top !== "auto")
      ) {
        seat = seat.parentElement;
      }
      const rect = notice.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        area: box(area),
        seat: seat === null || seat === area ? null : box(seat),
        notice: box(notice),
        retry: box(retry),
        heading: box(heading),
        noticeOnTop: hit !== null && notice.contains(hit),
        viewportHeight: window.innerHeight,
        areaScrollTop: area.scrollTop,
      };
    },
    { areaSelector: tabArea(tab), tab },
  );
}

/** The control the keyboard is on, when it is in the tab's body: its box and a name to say it by. */
function focusedInBody(page: Page, tab: SettingsTab): Promise<(Box & { name: string }) | null> {
  return page.evaluate((areaSelector) => {
    const area = document.querySelector<HTMLElement>(areaSelector);
    const focused = document.activeElement;
    if (area === null || focused === null || focused === area || !area.contains(focused)) {
      return null;
    }
    if (focused.closest('[role="alert"]') !== null) return null;
    const rect = focused.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      name: focused.getAttribute("data-testid") ?? focused.tagName,
    };
  }, tabArea(tab));
}

async function readSettingsTab(browser: Browser): Promise<void> {
  const context = await browser.newContext({
    ...vrtProjectUse({ viewport: "desktop", theme: "light" }),
    viewport: DESKTOP,
    storageState: VRT_STABLE_REALMS.staff.storageState,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  const page = await context.newPage();
  const at = `${DESKTOP.width}×${DESKTOP.height}`;
  try {
    let cutRead = false;
    await page.route(
      (url) => /^\/api\/org-settings-[a-z-]+\.data$/.test(url.pathname),
      async (route) => {
        if (cutRead && route.request().method() === "GET") await route.abort("failed");
        else await route.continue();
      },
    );
    await openStableTarget(page, "light", stableScanTarget("staff-settings-data"));
    const area = page.locator(tabArea("data"));
    const readFailed = area.getByTestId("settings-read-failed-data");
    const footOf = (tab: SettingsTab) =>
      page.locator(tabArea(tab)).evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
    const toFoot = () => footOf("data");

    // At the foot of the tab the settings' reads again are cut off.
    await toFoot();
    cutRead = true;
    await revalidateRoutes(page);
    await expect(readFailed).toBeVisible();
    await expect(readFailed).toHaveAttribute("role", "alert");
    const foot = await readTab(page, "data");
    expect(foot.areaScrollTop, `${at}: the tab is scrolled`).toBeGreaterThan(0);
    if (foot.seat === null) throw new Error(`${at}: nothing pins the notice`);
    expect
      .soft(foot.seat.top, `${at}: nothing of the body shows above the pinned box`)
      .toBeLessThanOrEqual(foot.area.top + EDGE_SLACK_PX);
    expect
      .soft(foot.notice.top, `${at}: the notice starts inside the tab's area`)
      .toBeGreaterThanOrEqual(foot.area.top - EDGE_SLACK_PX);
    expect
      .soft(foot.notice.bottom, `${at}: the notice ends in the upper half of the tab's area`)
      .toBeLessThanOrEqual((foot.area.top + foot.area.bottom) / 2 + EDGE_SLACK_PX);
    expect
      .soft(foot.retry.bottom, `${at}: the read-again hand is on screen`)
      .toBeLessThanOrEqual(foot.viewportHeight + EDGE_SLACK_PX);
    expect.soft(foot.noticeOnTop, `${at}: the notice is drawn over the body`).toBe(true);

    // The keyboard walks back from the last control of the security tab (its
    // fields stand closer than the notice is high): none is left under the notice.
    await page.getByTestId("settings-tab-security").click();
    const security = page.locator(tabArea("security"));
    await expect(security.getByTestId("settings-read-failed-security")).toBeVisible();
    await footOf("security");
    await security.evaluate((element) => {
      const controls = [
        ...element.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input, select"),
      ].filter((control) => control.getClientRects().length > 0);
      controls.at(-1)?.focus();
    });
    let walked = 0;
    for (;;) {
      const focused = await focusedInBody(page, "security");
      if (focused === null) break;
      walked += 1;
      const pinned = await readTab(page, "security");
      if (pinned.seat === null) throw new Error(`${at}: nothing pins the notice`);
      expect
        .soft(focused.top, `${at}: ${focused.name} with the focus is under the pinned box`)
        .toBeGreaterThanOrEqual(pinned.seat.bottom - EDGE_SLACK_PX);
      await page.keyboard.press("Shift+Tab");
    }
    expect(walked, `${at}: the walk passed the tab's controls`).toBeGreaterThan(1);
    // A field already in view just under the pinned box stays put when typed into.
    const typedAt = await security.evaluate((element) => {
      const field = element.querySelector<HTMLElement>('[data-testid="security-password-current"]');
      const notice = element.querySelector('[data-testid="settings-read-failed-security"]');
      if (field === null || notice === null)
        throw new Error("the security tab has no password field under a notice");
      element.scrollTop +=
        field.getBoundingClientRect().top - notice.getBoundingClientRect().bottom - 40;
      field.focus({ preventScroll: true });
      return element.scrollTop;
    });
    expect(
      typedAt,
      `${at}: the field stands under the pinned box, the tab scrolled`,
    ).toBeGreaterThan(0);
    await page.keyboard.type("a");
    expect(
      await security.evaluate((element) => element.scrollTop),
      `${at}: typing into a field in view moves nothing`,
    ).toBe(typedAt);
    await page.getByTestId("settings-tab-data").click();
    await expect(readFailed).toBeVisible();

    // Back at the top the notice is above the body and covers none of it.
    await area.evaluate((element) => {
      element.scrollTop = 0;
    });
    const top = await readTab(page, "data");
    expect(top.areaScrollTop).toBe(0);
    expect
      .soft(top.heading.top, `${at}: at the top the body starts under the notice`)
      .toBeGreaterThanOrEqual(top.notice.bottom - EDGE_SLACK_PX);

    // A screen lower than 30rem: the notice scrolls away with the body, and is there again at the top.
    await page.setViewportSize(LOW);
    await toFoot();
    const lowAt = `${LOW.width}×${LOW.height}`;
    const low = await readTab(page, "data");
    expect(low.viewportHeight).toBe(LOW.height);
    expect(low.areaScrollTop, `${lowAt}: the tab is scrolled`).toBeGreaterThan(0);
    expect(low.seat, `${lowAt}: nothing pins the notice`).toBeNull();
    expect
      .soft(low.notice.bottom, `${lowAt}: the notice has scrolled out above the tab's area`)
      .toBeLessThanOrEqual(low.area.top + EDGE_SLACK_PX);
    await area.evaluate((element) => {
      element.scrollTop = 0;
    });
    const lowTop = await readTab(page, "data");
    expect
      .soft(lowTop.notice.top, `${lowAt}: at the top the notice is inside the tab's area`)
      .toBeGreaterThanOrEqual(lowTop.area.top - EDGE_SLACK_PX);
    expect
      .soft(lowTop.heading.top, `${lowAt}: at the top the body starts under the notice`)
      .toBeGreaterThanOrEqual(lowTop.notice.bottom - EDGE_SLACK_PX);

    // The line is back: from the foot the hand reads again and the notice leaves.
    await page.setViewportSize(DESKTOP);
    await toFoot();
    cutRead = false;
    await area.getByTestId("settings-read-failed-data-retry").click();
    await expect(readFailed).toHaveCount(0);
    await expect(area.locator("h2").first()).toBeVisible();
  } finally {
    await context.close();
  }
}

for (const size of SIZES) {
  test(`after scrolling the candidate panel and failing to save at ${size.name} the error and Save button stay visible together and the reload error remains actionable`, async ({
    browser,
  }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) !== "light" ||
        viewportForProject(testInfo.project.name) !== "mobile",
      "Only mobile-light measures these theme-independent boxes because the context sets its own screen size",
    );
    test.setTimeout(150_000);
    await readAt(browser, size);
  });
}

const ONLY_MOBILE_LIGHT =
  "Only mobile-light measures these theme-independent boxes because the context sets its own viewport";

test("keeps the reload error and retry button below Close as schedule blocks scroll underneath at 320×568", async ({
  browser,
}, testInfo) => {
  test.skip(
    themeForProject(testInfo.project.name) !== "light" ||
      viewportForProject(testInfo.project.name) !== "mobile",
    ONLY_MOBILE_LIGHT,
  );
  test.setTimeout(90_000);
  await readStackedCalendar(browser);
});

test("pins reload errors to the top of the settings data tab at 1280×720 but scrolls them at 390px height", async ({
  browser,
}, testInfo) => {
  test.skip(
    themeForProject(testInfo.project.name) !== "light" ||
      viewportForProject(testInfo.project.name) !== "mobile",
    ONLY_MOBILE_LIGHT,
  );
  test.setTimeout(90_000);
  await readSettingsTab(browser);
});
