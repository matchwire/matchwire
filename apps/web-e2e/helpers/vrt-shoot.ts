/**
 * Route all visual captures through this helper so a new screenshot cannot skip the
 * checks in `vrt-shoot.test.ts`. Check the live DOM immediately before capture. A
 * mask list cannot show that a panel covers the intended element. Hide elements whose
 * masks would obscure other content before checking the clock. Check for unregistered
 * dates that omit the year and temporarily include the year to detect layout shifts
 * or text escaping a mask. For element captures, require masks to lie inside the
 * visible target. An isolated capture hides the surrounding page so corners show only
 * the background.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { boxesIntersect } from "./target-size.ts";
import { CLOCK_DERIVED_SURFACES, type ClockRect, isRectCovered } from "./vrt-clock-registry.ts";
import {
  clearMaskedInk,
  type HiddenMask,
  type Picture,
  settleMaskPaint,
} from "./vrt-mask-paint.ts";
import {
  findYearlessPaint,
  plantedYearHolds,
  plantYear,
  reportPlantedYear,
  reportYearlessPaint,
} from "./vrt-yearless-paint.ts";

/** Read each locator's matched elements and geometry in one DOM turn.
 * A locator.all() result contains nth locators, not element snapshots: a
 * disappearing countdown between all() and boundingBox() waits for its return.
 */
async function rectsOf(locators: readonly Locator[]): Promise<ClockRect[]> {
  const rects: ClockRect[] = [];
  for (const locator of locators) {
    rects.push(
      ...(await locator.evaluateAll((elements) =>
        elements.flatMap((element) => {
          const style = getComputedStyle(element);
          if (style.visibility === "hidden" || style.visibility === "collapse") return [];
          const { x, y, width, height } = element.getBoundingClientRect();
          return width > 0 && height > 0 ? [{ x, y, width, height }] : [];
        }),
      )),
    );
  }
  return rects;
}

interface Uncovered {
  readonly derivation: string;
  readonly selector: string;
  readonly why: string;
  readonly rect: ClockRect;
}

/**
 * Every registered clock-driven render inside this shot must sit inside one
 * mask rectangle. Returns the ones that do not.
 *
 * `scope` is the shot's own region for an element capture (the styleguide's
 * `#sg-<section>`); hits that do not reach it are not in the picture and are
 * not demanded. A whole-page capture passes `null` and demands all of them.
 */
async function findUncovered(
  page: Page,
  masks: readonly ClockRect[],
  scope: ClockRect | null,
): Promise<Uncovered[]> {
  const uncovered: Uncovered[] = [];
  for (const row of CLOCK_DERIVED_SURFACES) {
    const base = page.locator(row.selector);
    const scoped = row.onlyWhen === undefined ? base : base.filter({ hasText: row.onlyWhen });
    for (const rect of await rectsOf([scoped])) {
      if (scope !== null && !boxesIntersect(rect, scope, 0)) continue;
      if (isRectCovered(rect, masks)) continue;
      uncovered.push({
        derivation: row.derivation,
        selector: row.selector,
        why: row.why,
        rect,
      });
    }
  }
  return uncovered;
}

function report(name: string, uncovered: readonly Uncovered[]): string {
  const lines = uncovered.map(
    (one) =>
      `  - ${one.derivation} @ ${one.selector}\n` +
      `      box: x=${one.rect.x} y=${one.rect.y} w=${one.rect.width} h=${one.rect.height}\n` +
      `      why: ${one.why}`,
  );
  return [
    `${name}: ${uncovered.length} clock-driven render(s) are in this shot with no mask over them.`,
    ...lines,
    "",
    "Each one is text this shot will repaint on its own as the calendar moves.",
    "Add a mask to THIS entry that covers the box — and if the selector also",
    "reaches instances with no clock input, carry the row's `onlyWhen` filter",
    "onto the mask too, or the mask lands on copy that is under test.",
    "Do not answer this by deleting the registry row: helpers/vrt-clock-registry.ts",
    "is the enumeration, and dropping a row is how all six earlier faces broke.",
  ].join("\n");
}

/** The two things the shooter needs from the Playwright test it runs inside. */
export interface ShotSeat {
  /** Compare the capture with the baseline `name`. */
  capture(mask: Locator[]): Promise<void>;
  /** Leave one line on the running test about an element hidden for this shot. */
  note(hidden: HiddenMask): void;
}

/** What a capture shows besides its target and its masks. */
export interface ShotOptions {
  mask?: Locator[];
  /** A page capture: the whole document rather than the viewport. */
  fullPage?: boolean;
  /** An element capture: nothing but the element, its ancestors and what is inside it. */
  alone?: boolean;
}

/**
 * The marker the page carries while an element is captured alone, on each
 * element that is neither the target, an element it sits in, nor inside it.
 * It is written once, before the reading: an element the page mounts after it
 * carries none and stays drawn — the capture's own mask rectangles are such
 * elements, mounted on the document's root while the capture runs.
 */
const ALONE = "data-vrt-alone";

/** Hide everything but `target`, the elements it sits in and what is inside it. */
async function captureAlone(target: Locator): Promise<() => Promise<void>> {
  const page = target.page();
  const restore = async (): Promise<void> => {
    await page.evaluate((mark) => {
      for (const element of document.querySelectorAll(`[${mark}]`)) element.removeAttribute(mark);
      for (const style of document.querySelectorAll(`style[${mark}-style]`)) style.remove();
    }, ALONE);
  };
  try {
    await target.evaluate((subject, mark) => {
      for (let at: Element = subject; at.parentElement !== null; at = at.parentElement) {
        for (const sibling of at.parentElement.children) {
          if (sibling !== at) sibling.setAttribute(mark, "hide");
        }
      }
      const style = document.createElement("style");
      style.setAttribute(`${mark}-style`, "alone");
      style.textContent = `[${mark}], [${mark}] * { visibility: hidden !important; }`;
      document.head.append(style);
    }, ALONE);
  } catch (error) {
    await restore().catch(() => {});
    throw error;
  }
  return restore;
}

/**
 * The two conditions under which an element capture reads as part of the
 * viewport, so its masks can be read the way a viewport capture's are: every
 * masked element is inside the target, and the target's box is inside the
 * viewport (a capture of a box past its edge scrolls, and what rides with the
 * viewport would no longer be where the reading saw it). Returns why not.
 */
async function elementMaskRefusal(
  page: Page,
  target: Locator,
  box: ClockRect,
  mask: readonly Locator[],
): Promise<string | null> {
  const subject = await target.elementHandle();
  if (subject === null) return "the capture target is gone";
  try {
    const outside: string[] = [];
    for (const locator of mask) {
      outside.push(
        ...(await locator.evaluateAll(
          (elements, root) =>
            elements
              .filter((element) => !(root as Element).contains(element))
              .map(
                (element) => element.getAttribute("data-testid") ?? element.tagName.toLowerCase(),
              ),
          subject,
        )),
      );
    }
    if (outside.length > 0) {
      return `a mask outside the captured element: ${outside.join(", ")}`;
    }
  } finally {
    await subject.dispose().catch(() => {});
  }
  const view = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const SLACK = 0.5;
  if (
    box.x < -SLACK ||
    box.y < -SLACK ||
    box.x + box.width > view.width + SLACK ||
    box.y + box.height > view.height + SLACK
  ) {
    return `the captured element's box (x=${box.x} y=${box.y} w=${box.width} h=${box.height}) is not inside the ${view.width}×${view.height} viewport`;
  }
  return null;
}

/**
 * The shooter's order, with the capture and the test's record handed in:
 * refuse masks an element capture cannot read, hide what an element captured
 * alone does not hold, settle the masks on their own paint, prove the clock
 * coverage on what is left, read the year-less dates painted outside the
 * masks, plant the year on the ones under them and measure the boxes,
 * capture, and put the page back whether or not the capture succeeded.
 */
export async function shootSettled(
  target: Page | Locator,
  name: string,
  options: ShotOptions,
  seat: ShotSeat,
): Promise<void> {
  // `Page` has `goto`; `Locator` does not.
  const page = "goto" in target ? target : target.page();
  const mask = options.mask ?? [];

  // All measurements have to share one coordinate system. The target box is
  // main-frame viewport relative while the in-page getBoundingClientRect()
  // readings (including Playwright masks) are frame-local, so they agree only while
  // there is exactly one frame. No VRT surface has a child frame today; this
  // fails loudly on the day one appears rather than comparing nonsense.
  expect(page.frames(), `${name}: coverage geometry assumes a single frame`).toHaveLength(1);

  let scope: ClockRect | null = null;
  const picture: Picture = { kind: options.fullPage === true ? "document" : "viewport" };
  let restoreAlone = async (): Promise<void> => {};
  if ("goto" in target) {
    expect(options.alone, `${name}: only an element is captured alone`).not.toBe(true);
  } else {
    scope = await target.boundingBox();
    // Without this, an element with no box would fall through as `null` and be
    // read as "whole-page capture", silently demanding every registered render
    // on the page and blaming this shot for renders outside it.
    expect(scope, `${name}: element capture target has no box to scope against`).not.toBeNull();
    if (scope !== null && mask.length > 0) {
      const refusal = await elementMaskRefusal(page, target, scope, mask);
      expect(
        refusal,
        `${name}: an element capture takes masks only as its own viewport part`,
      ).toBeNull();
    }
    if (options.alone === true) restoreAlone = await captureAlone(target);
  }

  let captured = false;
  try {
    await shootOnSettledMasks(page, name, mask, scope, picture, seat);
    captured = true;
  } finally {
    // A failed capture is the error worth reading; a failed restore after it is not.
    await restoreAlone().catch((error: unknown) => {
      if (captured) throw error;
    });
  }
}

async function shootOnSettledMasks(
  page: Page,
  name: string,
  mask: Locator[],
  scope: ClockRect | null,
  picture: Picture,
  seat: ShotSeat,
): Promise<void> {
  const settled = await settleMaskPaint(page, mask, picture);
  let restoreInk = async (): Promise<void> => {};
  let captured = false;
  try {
    for (const hidden of settled.hidden) seat.note(hidden);
    // The entry's own list, not the settled one: a hidden element drops out of
    // the reading by itself, and a masked element outside the picture still
    // answers for a registered render inside it.
    const maskRects = await rectsOf(mask);
    const uncovered = await findUncovered(page, maskRects, scope);
    if (uncovered.length > 0) throw new Error(report(name, uncovered));
    const yearless = await findYearlessPaint(page, maskRects, scope, picture);
    if (yearless.unlisted.length > 0) {
      throw new Error(reportYearlessPaint(name, yearless.unlisted));
    }
    if (yearless.plantable) {
      const planted = await plantYear(page, mask, scope, picture);
      if (!plantedYearHolds(planted)) throw new Error(reportPlantedYear(name, planted));
    }
    // Last, because the checks above read the text that is painted.
    restoreInk = await clearMaskedInk(page, settled.mask);
    await seat.capture(settled.mask);
    captured = true;
  } finally {
    // A failed capture is the error worth reading; a failed restore after it is not.
    await Promise.all([restoreInk(), settled.restore()]).catch((error: unknown) => {
      if (captured) throw error;
    });
  }
}

/**
 * Capture `target` as `name`, having first proved on this very DOM that every
 * mask lands on its own element's paint, that every registered clock-driven
 * render in the picture is under one, that no year-less month/day the
 * ledger does not know is painted outside them, and that the ones under them
 * can gain their year without moving a box outside.
 */
export async function shootMasked(
  target: Page | Locator,
  name: string,
  options: ShotOptions = {},
): Promise<void> {
  await shootSettled(target, name, options, {
    capture: async (mask) => {
      if ("goto" in target) {
        await expect(target).toHaveScreenshot(name, { fullPage: options.fullPage ?? false, mask });
      } else {
        await expect(target).toHaveScreenshot(name, { mask });
      }
    },
    note: (hidden) => {
      test.info().annotations.push({
        type: "vrt-mask-hidden",
        description: `${name}: ${hidden.element} — ${hidden.reason}`,
      });
    },
  });
}
