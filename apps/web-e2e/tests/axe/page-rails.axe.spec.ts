import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { openStableTarget } from "../../helpers/axe-stable-target";
import { E2E_PORT } from "../../helpers/db";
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
 * The rail beside a page's body, read on the stable faces whose seeded page
 * is long enough to scroll the rail to where it is held. A picture is taken
 * at the top of the page, where no rail is held yet, so this spec reads
 * boxes.
 *
 * A rail that fits under the shell bar is held while the page scrolls: over
 * some stretch of the page its top edge does not move, and there it stands
 * under the bar — never behind it — and close to it. Each face is read at
 * 1280 wide, at the narrowest width where its rail stands beside the body,
 * and one pixel narrower, where the rail is part of the one column and no
 * box is held beside the body.
 *
 * The candidate's job posting is the decision frame with a rest under its
 * hands, and its rail is two boxes: the card of hands and the comparison.
 * On a window with room for the hands and not for both, the hands are held
 * and the comparison moves with the page at every position — its foot comes
 * above the bottom of the screen before the page ends — and nothing of it
 * shows through the held hands or between them and the bar. On a window
 * with room for both, both are held, one under the other as at the top of
 * the page. Which of the two it is follows the window without a reload.
 *
 * A rail too high for the room under the bar is not held: on the candidate's
 * `/profile` with two documents it moves with the page at every position,
 * and every control in it that Tab reaches from the top, and Shift+Tab from
 * the end, is whole between the bars when the focus lands on it. The
 * decision frame's rail is not held either once its hands do not fit: the
 * staff's candidate page, whose comparison stands over the hands and is
 * higher than the room, is read the same way, with its body made longer
 * than the rail inside the test — the seeded body is the shorter of the two.
 * On a window made high enough for those hands and not for what stands
 * under them, with the page half way down, one Tab from the hands' last
 * control and one Shift+Tab from the body's first land on a control under
 * the held hands: it is whole between the hands and the bottom of the
 * screen.
 *
 * Whether a rail is held follows the window without a reload: `/conditions`
 * is held at 1280×720, moves with the page at 1280×560, and is held again
 * at 1280×720.
 *
 * A held rail that grows past the room while the person works in it stays
 * where it is: on onboarding `/profile` at the end of the page, text added
 * in the rail by pointer, and by keyboard alone, leaves the paste field, the
 * add button, the added row and the import button between the bars. Once
 * the pointer and the focus have left the rail, it moves with the page.
 *
 * The rail is found by what it is, never by a class: a box held by `sticky`
 * that stands beside the body — no wider than six tenths of the page. A bar
 * is D-279's band: held on an edge of the viewport and as wide as the page.
 * Any other box held by `sticky` is counted, and a face has none. Only `mobile-light` runs it — a box
 * does not change with the theme — in a mouse context of its own.
 */

const WINDOW = { width: 1280, height: 720 } as const;
const LOW_WINDOW = { width: 1280, height: 560 } as const;
/** How far under the bar a held rail may stand. */
const NEAR_BAR_PX = 32;
/** Sub-pixel slack for a box read against another. */
const EDGE_SLACK_PX = 1;
const STEPS = 10;
/** A rail stands beside the body: the widest is half of the page's column. */
const BESIDE_BODY = 0.6;

type Size = { readonly width: number; readonly height: number };

/**
 * `from`: the narrowest width where the face stands its rail beside the
 * body. `height`: where the seeded page is too short at 720 to scroll the
 * rail to its place.
 */
const HELD_ON_SEED: readonly {
  face: VrtStableScanTargetId;
  from: number;
  height?: number;
}[] = [
  { face: "candidate-conditions", from: 981 },
  { face: "search-browse", from: 981 },
  { face: "staff-company", from: 1000 },
  { face: "staff-evaluate-detail", from: 981 },
  { face: "search-conversation", from: 901 },
  { face: "candidate-engagement", from: 901 },
  { face: "anonymous-public-job", from: 768, height: LOW_WINDOW.height },
];

async function openContext(browser: Browser, face: VrtStableScanTargetId): Promise<BrowserContext> {
  return browser.newContext({
    ...vrtProjectUse({ viewport: "desktop", theme: "light" }),
    viewport: WINDOW,
    hasTouch: false,
    storageState: VRT_STABLE_REALMS[stableScanTarget(face).realm].storageState as string,
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
}

/**
 * A new size, and every bar and rail of the page holding what it hands over
 * at that size (`handedLengthsSettled`). For a new window only: where a test
 * changes a rail's box under the hand, the product holds the height back.
 */
async function resizeAndSettle(page: Page, size: Size): Promise<void> {
  await page.setViewportSize(size);
  await handedLengthsSettled(page, { ...size, rails: true });
}

interface RailReading {
  scrollY: number;
  /** The rail's box. */
  top: number;
  bottom: number;
  /** The bottom edge of the bands on the top edge, and the top edge of those on the bottom edge. */
  clearTop: number;
  clearBottom: number;
}

/**
 * The boxes held beside the body, in the document's order, and the room
 * between the bars, at one scroll position.
 */
function readBoxes(page: Page, at: number, count: number): Promise<RailReading[] | string> {
  return page.evaluate(
    ({ fraction, beside, count }) => {
      const viewportHeight = document.documentElement.clientHeight;
      const pageWidth = document.body.getBoundingClientRect().width;
      window.scrollTo(
        0,
        Math.round((document.documentElement.scrollHeight - viewportHeight) * fraction),
      );
      let clearTop = 0;
      let clearBottom = viewportHeight;
      const rails: DOMRect[] = [];
      let others = 0;
      for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
        const style = getComputedStyle(element);
        if (style.position !== "sticky" && style.position !== "fixed") continue;
        if (style.pointerEvents === "none" || style.visibility === "hidden") continue;
        const box = element.getBoundingClientRect();
        if (box.height < 1) continue;
        if (box.width < pageWidth - 1) {
          if (style.position === "sticky" && box.width <= pageWidth * beside) rails.push(box);
          else others += 1;
          continue;
        }
        // A box as high as the screen is no band.
        if (box.height >= viewportHeight - 1) continue;
        if (Math.abs(box.top) <= 1) clearTop = Math.max(clearTop, box.bottom);
        else if (Math.abs(box.bottom - viewportHeight) <= 1) {
          clearBottom = Math.min(clearBottom, box.top);
        }
      }
      if (rails.length !== count || others > 0) {
        return `${rails.length} beside the body, ${others} other`;
      }
      return rails.map((rail) => ({
        scrollY: window.scrollY,
        top: rail.top,
        bottom: rail.bottom,
        clearTop,
        clearBottom,
      }));
    },
    { fraction: at, beside: BESIDE_BODY, count },
  );
}

/** The rail and the room between the bars, at one scroll position. */
async function readRail(page: Page, at: number): Promise<RailReading | string> {
  const boxes = await readBoxes(page, at, 1);
  return typeof boxes === "string" ? boxes : (boxes[0] as RailReading);
}

interface Walk {
  readings: RailReading[];
  held: RailReading[];
  room: number;
}

/** Of a box's readings, those where the page had moved since the one before and its top edge had not. */
function heldOf(readings: RailReading[]): RailReading[] {
  return readings.filter((reading, index) => {
    const before = readings[index - 1];
    return (
      before !== undefined &&
      reading.scrollY - before.scrollY >= 8 &&
      Math.abs(reading.top - before.top) <= EDGE_SLACK_PX
    );
  });
}

/**
 * The boxes held beside the body, each from the top of the page to its end,
 * with the readings where it was held.
 */
async function scrollThroughBoxes(page: Page, count: number): Promise<Walk[]> {
  const steps: RailReading[][] = [];
  for (let step = 0; step <= STEPS; step += 1) {
    const boxes = await readBoxes(page, step / STEPS, count);
    expect(typeof boxes, `${count} beside the body, read ${JSON.stringify(boxes)}`).toBe("object");
    steps.push(boxes as RailReading[]);
  }
  return Array.from({ length: count }, (_, box) => {
    const readings = steps.map((step) => step[box] as RailReading);
    const last = readings[readings.length - 1] as RailReading;
    return { readings, held: heldOf(readings), room: last.scrollY };
  });
}

/** The one rail of a face, from the top of the page to its end. */
async function scrollThrough(page: Page): Promise<Walk> {
  return (await scrollThroughBoxes(page, 1))[0] as Walk;
}

/** A rail that is not held is where the page's flow puts it at every position. */
function movedWithThePage({ readings }: { readings: RailReading[] }): string[] {
  const first = readings[0] as RailReading;
  return readings
    .filter(
      (reading) =>
        Math.abs(reading.top + reading.scrollY - first.top - first.scrollY) > EDGE_SLACK_PX,
    )
    .map((reading) => `at ${reading.scrollY}: top ${reading.top.toFixed(1)}`);
}

const skipOtherProjects = (name: string) =>
  themeForProject(name) !== "light" || viewportForProject(name) !== "mobile";

for (const { face, from, height = WINDOW.height } of HELD_ON_SEED) {
  test(`${face}: the rail is held under the shell bar from ${from} wide, and not below that width`, async ({
    browser,
  }, info) => {
    test.skip(skipOtherProjects(info.project.name), "mobile-light only");
    const context = await openContext(browser, face);
    const page = await context.newPage();
    try {
      await openStableTarget(page, "light", stableScanTarget(face));
      for (const width of [WINDOW.width, from]) {
        await resizeAndSettle(page, { width, height });
        const walk = await scrollThrough(page);
        expect(walk.held.length, `held somewhere at ${width} wide`).toBeGreaterThan(0);
        for (const reading of walk.held) {
          const under = reading.top - reading.clearTop;
          expect(under, `at ${width} wide, scrolled ${reading.scrollY}`).toBeGreaterThanOrEqual(0);
          expect(under, `at ${width} wide, scrolled ${reading.scrollY}`).toBeLessThanOrEqual(
            NEAR_BAR_PX,
          );
        }
      }
      // One pixel narrower the rail is part of the one column: no box is
      // held by `sticky` but the bars.
      await resizeAndSettle(page, { width: from - 1, height });
      expect(await readRail(page, 0.5)).toBe("0 beside the body, 0 other");
    } finally {
      await context.close();
    }
  });
}

/**
 * Tab from the top of the page to its end, or Shift+Tab from the end to the
 * top: how many controls in the rail the focus landed on, and those that
 * were not whole between the bars when it did.
 */
async function walkByKeyboard(
  page: Page,
  direction: "forward" | "backward",
): Promise<{ inRail: number; off: string[] }> {
  await page.evaluate((back) => {
    const room = document.documentElement.scrollHeight - window.innerHeight;
    window.scrollTo(0, back ? room : 0);
    const start = document.createElement("span");
    start.tabIndex = -1;
    start.setAttribute("data-page-rails-start", "");
    start.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;outline:none";
    if (back) document.body.append(start);
    else document.body.prepend(start);
    start.focus({ preventScroll: true });
  }, direction === "backward");
  const off: string[] = [];
  let inRail = 0;
  for (let step = 0; step < 300; step += 1) {
    await page.keyboard.press(direction === "forward" ? "Tab" : "Shift+Tab");
    const stop = await page.evaluate(
      ({ mark, beside }) => {
        const element = document.activeElement as HTMLElement | null;
        if (element === null || element === document.body) return "end" as const;
        if (element.hasAttribute(mark) || element.hasAttribute("data-page-rails-start")) {
          return "end" as const;
        }
        element.setAttribute(mark, "");
        const viewportHeight = document.documentElement.clientHeight;
        const pageWidth = document.body.getBoundingClientRect().width;
        let clearTop = 0;
        let clearBottom = viewportHeight;
        let rail = false;
        for (const box of document.body.querySelectorAll<HTMLElement>("*")) {
          const style = getComputedStyle(box);
          if (style.position !== "sticky" && style.position !== "fixed") continue;
          if (style.pointerEvents === "none" || style.visibility === "hidden") continue;
          const rect = box.getBoundingClientRect();
          if (rect.height < 1) continue;
          if (rect.width < pageWidth - 1) {
            if (
              style.position === "sticky" &&
              rect.width <= pageWidth * beside &&
              box.contains(element)
            ) {
              rail = true;
            }
            continue;
          }
          if (rect.height >= viewportHeight - 1) continue;
          if (Math.abs(rect.top) <= 1) clearTop = Math.max(clearTop, rect.bottom);
          else if (Math.abs(rect.bottom - viewportHeight) <= 1) {
            clearBottom = Math.min(clearBottom, rect.top);
          }
        }
        if (!rail) return "outside" as const;
        const rect = element.getBoundingClientRect();
        const own = getComputedStyle(element);
        const lineHeight = Number.parseFloat(own.lineHeight);
        // A multi-line text field is brought by its caret, not by its box: one line of it.
        const line =
          element.tagName === "TEXTAREA"
            ? Number.isNaN(lineHeight)
              ? Number.parseFloat(own.fontSize) * 1.2
              : lineHeight
            : rect.height;
        const seen = Math.min(rect.bottom, clearBottom) - Math.max(rect.top, clearTop);
        return {
          name: element.getAttribute("data-testid") ?? element.tagName.toLowerCase(),
          whole: seen >= Math.min(rect.height, line) - 0.5,
          at: `${rect.top.toFixed(1)}–${rect.bottom.toFixed(1)}, clear ${clearTop.toFixed(1)}–${clearBottom.toFixed(1)}`,
        };
      },
      { mark: `data-page-rails-${direction}`, beside: BESIDE_BODY },
    );
    if (stop === "end") break;
    if (stop === "outside") continue;
    inRail += 1;
    if (!stop.whole) off.push(`${stop.name} ${stop.at}`);
  }
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    for (const start of document.querySelectorAll("[data-page-rails-start]")) start.remove();
  });
  return { inRail, off };
}

test("candidate-profile: a rail higher than the room under the bar moves with the page, and what the keyboard reaches in it is on screen", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  test.slow();
  const context = await openContext(browser, "candidate-profile");
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("candidate-profile"));
    const walk = await scrollThrough(page);
    const first = walk.readings[0] as RailReading;
    expect(
      first.bottom - first.top,
      "the rail is higher than the room under the bar",
    ).toBeGreaterThan(first.clearBottom - first.clearTop);
    expect(walk.room).toBeGreaterThan(0);
    expect(movedWithThePage(walk)).toEqual([]);

    for (const direction of ["forward", "backward"] as const) {
      const { inRail, off } = await walkByKeyboard(page, direction);
      expect(inRail, `controls in the rail, ${direction}`).toBeGreaterThan(5);
      expect(off, direction).toEqual([]);
    }
  } finally {
    await context.close();
  }
});

/**
 * The staff's candidate page with its body made longer than the rail — the
 * seeded body is the shorter of the two, so nothing would be held over any
 * stretch of the page. Returns the hands' foot and the rail's, both under
 * the rail's top edge.
 */
function lengthenRoomBody(page: Page): Promise<{ hands: number; whole: number } | null> {
  return page.evaluate(() => {
    const card = document.querySelector('[data-testid="hands-card"]');
    const rail = card?.closest("aside");
    const body = rail?.nextElementSibling;
    const last = rail?.lastElementChild?.lastElementChild;
    if (card == null || rail == null || !(body instanceof HTMLElement) || last == null) return null;
    const top = rail.getBoundingClientRect().top;
    const whole = last.getBoundingClientRect().bottom - top;
    body.style.minHeight = `${Math.ceil(whole) + 1500}px`;
    return { hands: card.getBoundingClientRect().bottom - top, whole };
  });
}

test("find-candidate-room: the decision frame's rail moves with the page when its hands do not fit under the bar, and what the keyboard reaches in it is on screen", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  test.slow();
  const context = await openContext(browser, "find-candidate-room");
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("find-candidate-room"));
    const rail = await lengthenRoomBody(page);
    expect(rail, "the rail, its body and its card of hands").not.toBeNull();
    const [hands, rest] = (await scrollThroughBoxes(page, 2)) as [Walk, Walk];
    const first = hands.readings[0] as RailReading;
    expect(rail?.hands, "the foot of the hands is past the room under the bar").toBeGreaterThan(
      first.clearBottom - first.clearTop,
    );
    expect(hands.room).toBeGreaterThan(1000);
    expect(movedWithThePage(hands)).toEqual([]);
    expect(movedWithThePage(rest)).toEqual([]);

    for (const direction of ["forward", "backward"] as const) {
      const { inRail, off } = await walkByKeyboard(page, direction);
      expect(inRail, `controls in the rail, ${direction}`).toBeGreaterThan(5);
      expect(off, direction).toEqual([]);
    }
  } finally {
    await context.close();
  }
});

/**
 * With the page half way down — the rest scrolled behind the held hands or
 * above the screen — the focus is put on the control next to the rest (the
 * last one in the hands, or the first one in the body) without moving the
 * page, and one press of `key` takes it into the rest. Where that control
 * stands against the hands' foot and the bottom of the screen.
 */
function stepUnderHands(page: Page, key: "Tab" | "Shift+Tab"): Promise<string> {
  const controls =
    'a[href],button:not([disabled]),input:not([type="hidden"]):not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';
  return page
    .evaluate(
      ({ beside, controls, forward }) => {
        const viewportHeight = document.documentElement.clientHeight;
        const pageWidth = document.body.getBoundingClientRect().width;
        window.scrollTo(
          0,
          Math.round((document.documentElement.scrollHeight - viewportHeight) / 2),
        );
        const [hands, rest] = [...document.body.querySelectorAll<HTMLElement>("*")].filter(
          (element) => {
            const box = element.getBoundingClientRect();
            return (
              getComputedStyle(element).position === "sticky" &&
              box.height >= 1 &&
              box.width <= pageWidth * beside
            );
          },
        );
        const body = hands?.parentElement?.nextElementSibling;
        const shown = (within: Element | null | undefined) =>
          [...(within?.querySelectorAll<HTMLElement>(controls) ?? [])].filter(
            (control) => control.getClientRects().length > 0,
          );
        const from = forward ? shown(hands).at(-1) : shown(body)[0];
        if (hands === undefined || rest === undefined || from === undefined) return false;
        hands.setAttribute("data-page-rails-hands", "");
        rest.setAttribute("data-page-rails-rest", "");
        from.focus({ preventScroll: true });
        return document.activeElement === from;
      },
      { beside: BESIDE_BODY, controls, forward: key === "Tab" },
    )
    .then(async (ready) => {
      if (!ready) return "no control next to the rest";
      await page.keyboard.press(key);
      return page.evaluate(() => {
        const hands = document.querySelector("[data-page-rails-hands]");
        const rest = document.querySelector("[data-page-rails-rest]");
        hands?.removeAttribute("data-page-rails-hands");
        rest?.removeAttribute("data-page-rails-rest");
        const control = document.activeElement;
        if (hands == null || rest == null || control === null || !rest.contains(control)) {
          return "the focus did not land in the rest";
        }
        const foot = hands.getBoundingClientRect().bottom;
        const box = control.getBoundingClientRect();
        (control as HTMLElement).blur();
        return box.top >= foot - 0.5 && box.bottom <= document.documentElement.clientHeight + 0.5
          ? "whole under the hands"
          : `${box.top.toFixed(1)}–${box.bottom.toFixed(1)}, the hands' foot ${foot.toFixed(1)}`;
      });
    });
}

test("find-candidate-room: on a window with room for the hands and not for what stands under them, the hands are held and a control the keyboard steps to under them is on screen", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  test.slow();
  const context = await openContext(browser, "find-candidate-room");
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("find-candidate-room"));
    const rail = await lengthenRoomBody(page);
    expect(rail, "the rail, its body and its card of hands").not.toBeNull();
    const lengths = rail as { hands: number; whole: number };
    const bars = (await readBoxes(page, 0, 2)) as RailReading[];
    expect(typeof bars, `two boxes beside the body, read ${JSON.stringify(bars)}`).toBe("object");
    const { clearTop } = bars[0] as RailReading;
    // High enough for the hands with the gap over them, half the rest short of the whole.
    const height = Math.ceil(
      clearTop + NEAR_BAR_PX + lengths.hands + (lengths.whole - lengths.hands) / 2,
    );
    await resizeAndSettle(page, { width: WINDOW.width, height });
    const [hands, rest] = (await scrollThroughBoxes(page, 2)) as [Walk, Walk];
    expect(hands.held.length, "the hands are held somewhere").toBeGreaterThan(0);
    expect(movedWithThePage(rest), "the rest moves with the page").toEqual([]);

    // In the page's own order the focus reaches the rest near the top of the
    // page, where it stands under the hands in the flow; it is behind them
    // only once the page has been scrolled.
    expect(await stepUnderHands(page, "Tab"), "Tab from the hands").toBe("whole under the hands");
    expect(await stepUnderHands(page, "Shift+Tab"), "Shift+Tab from the body").toBe(
      "whole under the hands",
    );
  } finally {
    await context.close();
  }
});

/** The job posting's controls and comparison both fit below the bar at this size. */
const HIGH_WINDOW = { width: 1440, height: 900 } as const;

/**
 * With the page scrolled until the comparison's top edge is `over` px above
 * the foot of the bar (`bar`), the comparison lies behind the gap over the
 * hands and behind the hands. What shows of it, empty when nothing does:
 * the middle of that gap is not the comparison's to the pointer, and the box
 * holding the hands has a sheet of the page's ground behind its cards, as
 * large as the box, and the strip the rail lays over that gap is painted in
 * the same ground — a hit is a box, not paint, so the colour is read too.
 */
function readShowingThrough(page: Page, bar: number, over: number): Promise<string[] | string> {
  return page.evaluate(
    ({ beside, bar, over }) => {
      const pageWidth = document.body.getBoundingClientRect().width;
      const parts = [...document.body.querySelectorAll<HTMLElement>("*")].filter((element) => {
        const box = element.getBoundingClientRect();
        return (
          getComputedStyle(element).position === "sticky" &&
          box.height >= 1 &&
          box.width <= pageWidth * beside
        );
      });
      const [hands, rest] = parts;
      if (hands === undefined || rest === undefined || parts.length !== 2) {
        return `${parts.length} beside the body`;
      }
      window.scrollBy(0, rest.getBoundingClientRect().top - bar + over);
      const held = hands.getBoundingClientRect();
      const under = rest.getBoundingClientRect();
      // The premise: the comparison's box spans the gap and the hands' box.
      if (held.top - bar < 1 || under.top > bar || under.bottom < held.bottom) {
        return `the comparison ${under.top}–${under.bottom} is not behind the hands ${held.top}–${held.bottom} under ${bar}`;
      }
      const showing: string[] = [];
      const front = document.elementFromPoint(held.left + held.width / 2, (bar + held.top) / 2);
      if (front !== null && rest.contains(front))
        showing.push("the gap over the hands, to the pointer");
      const ground = getComputedStyle(document.body).backgroundColor;
      // The strip over the gap is the rail's own first box.
      const strip = getComputedStyle(hands.parentElement as HTMLElement, "::before");
      // The hands' ground is a sheet behind their cards, as large as their box.
      const sheet = getComputedStyle(hands, "::before");
      if (
        sheet.backgroundColor !== ground ||
        Number.parseFloat(sheet.height) < held.height - 0.5 ||
        Number.parseFloat(sheet.width) < held.width - 0.5
      ) {
        showing.push("the hands' box, painted");
      }
      if (
        strip.backgroundColor !== ground ||
        Number.parseFloat(strip.height) < held.top - bar - 0.5
      ) {
        showing.push("the gap over the hands, painted");
      }
      return /rgba\(.*, 0\)|transparent/.test(ground) ? "the page has no ground" : showing;
    },
    { beside: BESIDE_BODY, bar, over },
  );
}

/**
 * With the page at its top and the hands where the flow puts them: the
 * hands start at the rail's own top edge, and just above them nothing of the
 * rail is in front.
 */
function readStripAtTheTop(page: Page): Promise<string[]> {
  return page.evaluate((beside) => {
    const pageWidth = document.body.getBoundingClientRect().width;
    const hands = [...document.body.querySelectorAll<HTMLElement>("*")].find((element) => {
      const box = element.getBoundingClientRect();
      return (
        getComputedStyle(element).position === "sticky" &&
        box.height >= 1 &&
        box.width <= pageWidth * beside
      );
    });
    const rail = hands?.parentElement;
    if (hands === undefined || rail == null) return ["no rail"];
    const box = hands.getBoundingClientRect();
    const found: string[] = [];
    if (Math.abs(box.top - rail.getBoundingClientRect().top) > 0.5) {
      found.push(
        `the hands start ${box.top - rail.getBoundingClientRect().top} under the rail's top`,
      );
    }
    const above = document.elementFromPoint(box.left + box.width / 2, box.top - 2);
    if (above !== null && rail.contains(above)) found.push("the rail is in front above the hands");
    return found;
  }, BESIDE_BODY);
}

for (const width of [WINDOW.width, 941]) {
  test(`search-job at ${width} wide: with room for the hands and not for the comparison, the hands are held, the comparison moves with the page and its foot is read before the page ends`, async ({
    browser,
  }, info) => {
    test.skip(skipOtherProjects(info.project.name), "mobile-light only");
    const context = await openContext(browser, "search-job");
    const page = await context.newPage();
    try {
      await openStableTarget(page, "light", stableScanTarget("search-job"));
      await resizeAndSettle(page, { width, height: WINDOW.height });
      const [hands, rest] = (await scrollThroughBoxes(page, 2)) as [Walk, Walk];
      const top = hands.readings[0] as RailReading;
      const foot = rest.readings[0] as RailReading;
      const room = top.clearBottom - top.clearTop;
      expect(top.bottom - top.top, "the hands fit under the bar").toBeLessThan(room - NEAR_BAR_PX);
      expect(foot.bottom - top.top, "the two together do not").toBeGreaterThan(room);

      expect(hands.held.length, "the hands are held somewhere").toBeGreaterThan(0);
      for (const reading of hands.held) {
        const under = reading.top - reading.clearTop;
        expect(under, `scrolled ${reading.scrollY}`).toBeGreaterThanOrEqual(0);
        expect(under, `scrolled ${reading.scrollY}`).toBeLessThanOrEqual(NEAR_BAR_PX);
      }
      expect(movedWithThePage(rest), "the comparison moves with the page").toEqual([]);
      const read = rest.readings.filter(
        (reading) =>
          reading.scrollY < rest.room && reading.bottom <= reading.clearBottom + EDGE_SLACK_PX,
      );
      expect(
        read.length,
        "the comparison's foot is on screen before the page ends",
      ).toBeGreaterThan(0);

      // At the top of the page the strip that will cover the gap over the
      // held hands takes no room in the rail and lies over nothing above it.
      await readBoxes(page, 0, 2);
      expect(await readStripAtTheTop(page)).toEqual([]);
      expect(await readShowingThrough(page, top.clearTop, 2 * NEAR_BAR_PX)).toEqual([]);

      // One pixel narrower the rail is part of the one column: no box is
      // held by `sticky` but the bars.
      if (width !== WINDOW.width) {
        await resizeAndSettle(page, { width: width - 1, height: WINDOW.height });
        expect(await readRail(page, 0.5)).toBe("0 beside the body, 0 other");
      }
    } finally {
      await context.close();
    }
  });
}

test("search-job: with room for the hands and the comparison both are held as one, and which of the two it is follows the window with no reload", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  const context = await openContext(browser, "search-job");
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("search-job"));
    const alone = async () => {
      const [hands, rest] = (await scrollThroughBoxes(page, 2)) as [Walk, Walk];
      expect(hands.held.length, "the hands are held somewhere").toBeGreaterThan(0);
      expect(movedWithThePage(rest), "the comparison moves with the page").toEqual([]);
    };
    await alone();
    await resizeAndSettle(page, HIGH_WINDOW);
    const [hands, rest] = (await scrollThroughBoxes(page, 2)) as [Walk, Walk];
    expect(hands.held.length, "the hands are held somewhere").toBeGreaterThan(0);
    expect(rest.held.length, "the comparison is held somewhere").toBeGreaterThan(0);
    // One under the other at every position, as at the top of the page.
    const gapAt = (step: number) =>
      (rest.readings[step] as RailReading).top - (hands.readings[step] as RailReading).bottom;
    for (let step = 1; step <= STEPS; step += 1) {
      expect(Math.abs(gapAt(step) - gapAt(0)), `step ${step}`).toBeLessThanOrEqual(EDGE_SLACK_PX);
    }
    // A whole rail that fits exactly is held the same way; one pixel lower,
    // the comparison moves.
    const top = hands.readings[0] as RailReading;
    const held = hands.held[0] as RailReading;
    const whole = Math.ceil((rest.readings[0] as RailReading).bottom - top.top);
    const exact = held.top + whole;
    expect(Number.isInteger(exact), `the hands are held on a whole pixel, ${held.top}`).toBe(true);
    await resizeAndSettle(page, { width: HIGH_WINDOW.width, height: exact });
    const [fitHands, fitRest] = (await scrollThroughBoxes(page, 2)) as [Walk, Walk];
    const fit = fitHands.held[0];
    expect(fit, `the hands are held at ${exact} high`).toBeDefined();
    expect((fit?.clearBottom ?? 0) - (fit?.top ?? 0) - whole, "nothing to spare").toBe(0);
    expect(fitRest.held.length, `the comparison is held at ${exact} high`).toBeGreaterThan(0);
    const fitGapAt = (step: number) =>
      (fitRest.readings[step] as RailReading).top - (fitHands.readings[step] as RailReading).bottom;
    for (let step = 1; step <= STEPS; step += 1) {
      expect(
        Math.abs(fitGapAt(step) - gapAt(0)),
        `at ${exact} high, step ${step}`,
      ).toBeLessThanOrEqual(EDGE_SLACK_PX);
    }
    await resizeAndSettle(page, { width: HIGH_WINDOW.width, height: exact - 1 });
    await alone();
    await resizeAndSettle(page, WINDOW);
    await alone();
  } finally {
    await context.close();
  }
});

/** Where the rail's paste field, its add button, the added row and the import button stand. */
function readWorkedControls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const viewportHeight = document.documentElement.clientHeight;
    const pageWidth = document.body.getBoundingClientRect().width;
    let clearTop = 0;
    let clearBottom = viewportHeight;
    for (const box of document.body.querySelectorAll<HTMLElement>("*")) {
      const style = getComputedStyle(box);
      if (style.position !== "sticky" && style.position !== "fixed") continue;
      const rect = box.getBoundingClientRect();
      if (rect.height < 1 || rect.width < pageWidth - 1 || rect.height >= viewportHeight - 1) {
        continue;
      }
      if (Math.abs(rect.top) <= 1) clearTop = Math.max(clearTop, rect.bottom);
      else if (Math.abs(rect.bottom - viewportHeight) <= 1) {
        clearBottom = Math.min(clearBottom, rect.top);
      }
    }
    return ["import-paste-input", "import-paste-add", "import-staged", "import-submit"].flatMap(
      (id) => {
        const element = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
        if (element === null) return [`${id} missing`];
        const rect = element.getBoundingClientRect();
        return rect.top >= clearTop - 0.5 && rect.bottom <= clearBottom + 0.5
          ? []
          : [
              `${id} ${rect.top.toFixed(1)}–${rect.bottom.toFixed(1)}, clear ${clearTop.toFixed(1)}–${clearBottom.toFixed(1)}`,
            ];
      },
    );
  });
}

for (const hand of ["pointer", "keyboard"] as const) {
  test(`onboarding-profile: a held rail that grows while the person works in it by ${hand} stays where it is, and moves with the page once they leave it`, async ({
    browser,
  }, info) => {
    test.skip(skipOtherProjects(info.project.name), "mobile-light only");
    test.slow();
    const context = await openContext(browser, "onboarding-profile");
    const page = await context.newPage();
    try {
      await openStableTarget(page, "light", stableScanTarget("onboarding-profile"));
      // At the end of the page, where a rail back in the page's flow is above the screen.
      const before = await readRail(page, 1);
      expect(typeof before, `one rail on the face, read ${JSON.stringify(before)}`).toBe("object");
      const held = before as RailReading;
      const room = held.clearBottom - held.clearTop;
      // The premise: the rail fits and is held where the page ends. A rail
      // that tipped to moving with the page would read the same with or
      // without what is under test.
      expect(held.bottom - held.top, "the rail fits under the bar").toBeLessThanOrEqual(room);
      expect(held.bottom, "the rail is held where the page ends").toBeGreaterThan(held.clearTop);
      const paste = page.getByTestId("import-paste-input");
      if (hand === "pointer") {
        await paste.click();
        await page.keyboard.type("Work history: Backend developer at Example Inc., 2019–2024.");
        await page.getByTestId("import-paste-add").click();
      } else {
        await paste.focus();
        await page.keyboard.type("Work history: Backend developer at Example Inc., 2019–2024.");
        await page.keyboard.press("Tab");
        await expect(page.getByTestId("import-paste-add")).toBeFocused();
        await page.keyboard.press("Enter");
      }
      await expect(page.getByTestId("import-staged")).toBeVisible();
      // The pressed button turned off and passed the focus to the field it emptied.
      await expect(paste).toBeFocused();
      await page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      const rail = page.getByTestId("import-rail-slot");
      const grown = (await rail.boundingBox())?.height ?? 0;
      expect(grown, "the rail grew past the room under the bar").toBeGreaterThan(room);
      expect(await readWorkedControls(page)).toEqual([]);

      if (hand === "pointer") {
        // The focus is in the rail's field and holds the rail wherever the
        // mouse is: the person leaves it by pressing the page outside it.
        await page.mouse.click(40, 140);
        await expect(paste).not.toBeFocused();
      } else {
        // On by Tab until the focus lands on a control outside the rail.
        const outside = () =>
          rail.evaluate(
            (box) =>
              document.activeElement !== null &&
              document.activeElement !== document.body &&
              !box.contains(document.activeElement),
          );
        for (let step = 0; step < 40 && !(await outside()); step += 1) {
          await page.keyboard.press("Tab");
        }
        expect(await outside(), "the focus left the rail").toBe(true);
      }
      await page.evaluate(
        () => new Promise<void>((done) => setTimeout(() => requestAnimationFrame(() => done()), 0)),
      );
      const walk = await scrollThrough(page);
      expect(walk.room).toBeGreaterThan(0);
      expect(movedWithThePage(walk)).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test("candidate-conditions: the rail lets go on a window too low for it and is held again on one high enough, with no reload", async ({
  browser,
}, info) => {
  test.skip(skipOtherProjects(info.project.name), "mobile-light only");
  const context = await openContext(browser, "candidate-conditions");
  const page = await context.newPage();
  try {
    await openStableTarget(page, "light", stableScanTarget("candidate-conditions"));
    expect((await scrollThrough(page)).held.length).toBeGreaterThan(0);
    await resizeAndSettle(page, LOW_WINDOW);
    const low = await scrollThrough(page);
    expect(low.room).toBeGreaterThan(0);
    expect(movedWithThePage(low)).toEqual([]);
    await resizeAndSettle(page, WINDOW);
    expect((await scrollThrough(page)).held.length).toBeGreaterThan(0);
  } finally {
    await context.close();
  }
});
