import { expect, type Locator, type Page } from "@playwright/test";
import jaCommon from "../../web/app/locales/ja/common.json" with { type: "json" };
import { collectPageMetrics, pageOverflowPx } from "./reflow-geometry";

/**
 * The walks of what a decision card opens — the chat panel, the calendar
 * panel, the proposal picker — when its own read is cut off (design ledger
 * D-295), for the suites that hold the seeds of those cards. Only that one
 * read is gripped, so the code, the page and every other read arrive as
 * usual. The vessel must stay open over the page and say so where its
 * content goes; the Banner's one hand reads again and the content arrives.
 * One document throughout.
 */

/**
 * A vessel's first opening is one read on the production build. The dev
 * server draws under StrictMode, which runs the opening's effect twice, so
 * only a floor is held there.
 */
const EXACT_READS = process.env.MW_E2E_WEB_SERVER === "prod";

function expectReads(reads: readonly string[], count: number): void {
  if (EXACT_READS) expect(reads).toHaveLength(count);
  else expect(reads.length).toBeGreaterThanOrEqual(count);
}

interface MarkedWindow {
  __cardReadFailedDocument?: boolean;
}

export interface GrippedRead {
  /** From here the read is cut off on the wire. */
  cut: () => void;
  /** From here it arrives again. */
  restore: () => void;
  /** Reads that were cut off, and reads that were let through, so far — each by its query string. */
  dropped: () => readonly string[];
  passed: () => readonly string[];
  /** The page is the document the grip was taken on, and no error screen took its place. */
  pageKept: () => Promise<void>;
  /** Let go of the read. */
  release: () => Promise<void>;
}

/** Take hold of the GET reads of `readPath` (a `.data` pathname); they pass until `cut`. */
export async function gripRead(
  page: Page,
  readPath: string,
  errors = jaCommon.error,
): Promise<GrippedRead> {
  let cut = false;
  const dropped: string[] = [];
  const passed: string[] = [];
  const isRead = (url: URL) => url.pathname === readPath;
  await page.route(isRead, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const query = new URL(route.request().url()).search;
    if (cut) {
      dropped.push(query);
      await route.abort("failed");
    } else {
      passed.push(query);
      await route.continue();
    }
  });
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.evaluate(() => {
    (window as MarkedWindow).__cardReadFailedDocument = true;
  });
  return {
    cut: () => {
      cut = true;
    },
    restore: () => {
      cut = false;
    },
    dropped: () => dropped,
    passed: () => passed,
    pageKept: async () => {
      await expect(page.getByRole("link", { name: errors.backHome })).toHaveCount(0);
      await expect(page.getByText(errors.loadFailed)).toHaveCount(0);
      expect(
        await page.evaluate(() => (window as MarkedWindow).__cardReadFailedDocument === true),
      ).toBe(true);
    },
    release: () => page.unroute(isRead),
  };
}

/**
 * Hold still the re-read a page makes of itself every fifteen seconds while
 * it is on screen (the matched tab, the staff home, the job room): the page
 * reads its visibility at each tick, and is told it is hidden. A walk that
 * counts a part's reads holds it, so the only reads are the ones it asked
 * for. Returns the hand that lets the page see itself again.
 */
export async function holdPageRereads(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  });
  return async () => {
    await page.evaluate(() => {
      delete (document as { visibilityState?: unknown }).visibilityState;
    });
  };
}

export async function expectHeldInside(inner: Locator, outer: Locator): Promise<void> {
  const innerBox = await inner.boundingBox();
  const outerBox = await outer.boundingBox();
  if (innerBox === null || outerBox === null) throw new Error("a box to measure is not drawn");
  expect(innerBox.x).toBeGreaterThanOrEqual(outerBox.x - 0.5);
  expect(innerBox.x + innerBox.width).toBeLessThanOrEqual(outerBox.x + outerBox.width + 0.5);
}

export async function walkCutCardRead(
  page: Page,
  walk: {
    errors?: typeof jaCommon.error;
    /** The pathname of the vessel's read, e.g. `/messages/<threadId>/window.data`. */
    readPath: string;
    /** Presses the card's door. */
    open: () => Promise<void>;
    /** The Banner's test id inside the vessel. */
    banner: string;
    /** What stands while the read is failed: the vessel, the page behind it, what was typed. */
    kept: () => Promise<void>;
    /** The vessel's content, and where the focus went. */
    contentShown: () => Promise<void>;
    /** The box the Banner must wrap inside at the 320 floor. */
    narrowBox?: Locator;
  },
): Promise<void> {
  const errors = walk.errors ?? jaCommon.error;
  const read = await gripRead(page, walk.readPath, errors);
  const banner = page.getByTestId(walk.banner);
  const retry = page.getByTestId(`${walk.banner}-retry`);
  const isRead = (url: string) => new URL(url).pathname === walk.readPath;

  // The line drops for the vessel's read; the person presses the door.
  read.cut();
  const failed = page.waitForEvent("requestfailed", (request) => isRead(request.url()));
  await walk.open();
  await failed;
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toContainText(errors.readFailed);
  await expect(retry).toHaveText(errors.reload);
  await expect(page.getByTestId("panel-pending")).toHaveCount(0);
  await walk.kept();
  await read.pageKept();
  expectReads(read.dropped(), 1);

  if (walk.narrowBox !== undefined) {
    const wide = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 720 });
    await expect(banner).toBeVisible();
    await expectHeldInside(banner, walk.narrowBox);
    await expectHeldInside(retry, banner);
    expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
    await page.setViewportSize(wide ?? { width: 1280, height: 720 });
    await expect(banner).toBeVisible();
  }

  // The line is back: the Banner's one hand reads again.
  read.restore();
  const answered = page.waitForResponse((response) => isRead(response.url()) && response.ok());
  await retry.click();
  await answered;
  await expect(banner).toHaveCount(0);
  await walk.contentShown();
  await read.pageKept();
  // One read for the press of the door, one for the press of the hand.
  expectReads(read.dropped(), 1);
  expectReads(read.passed(), 1);
  await read.release();
}
