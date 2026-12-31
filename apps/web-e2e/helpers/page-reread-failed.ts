import { expect, type Page } from "@playwright/test";
import jaCommon from "../../web/app/locales/ja/common.json" with { type: "json" };

/**
 * The walk of a page left open through its own re-read (design ledger
 * D-295): the pages with match cards read themselves again every fifteen
 * seconds, and a page that was handed a source reads itself again every five
 * while the source is processing. A re-read that never reaches the server
 * must leave the page, what is open on it and what was typed into it exactly
 * as they are — no error screen, no sentence — and the next beat reads again.
 *
 * The beat is the page's own clock, moved forward by hand: the walk installs
 * Playwright's clock before the page opens and never waits out a real beat.
 * Nothing is waited for by the wall clock either — a beat is over when its
 * read was seen to fail, or to arrive.
 */

/** How often a page with match cards re-reads itself (`MATCH_REFRESH_INTERVAL_MS`). */
export const MATCH_BEAT_MS = 15_000;
/** How often a page re-reads itself while a source it was handed is processing (`IMPORT_POLL_INTERVAL_MS`). */
export const IMPORT_BEAT_MS = 5_000;

/** How long one look for a beat's reads lasts before the clock is moved again. */
const BEAT_LOOK_MS = 4_000;

/** A beat the page skipped — it was still settling the one before — is simply moved to again. */
const BEAT_TRIES = 8;

interface MarkedWindow {
  __pageRereadDocument?: boolean;
}

/** Take the page's clock in hand. Call before the page under the walk is opened. */
export async function holdPageClock(page: Page): Promise<void> {
  await page.clock.install();
}

export interface PageRereadWalk {
  errors?: typeof jaCommon.error;
  /** The length of one beat of the page's clock: {@link MATCH_BEAT_MS} or {@link IMPORT_BEAT_MS}. */
  beatMs: typeof MATCH_BEAT_MS | typeof IMPORT_BEAT_MS;
  /** The pathname of the page's own read, e.g. `/org/decisions.data`. A page inside a shell reads the shell under the same pathname. */
  readPath: string;
  /** How many GETs one beat makes under that pathname: one for a page that draws its own shell or whose shell the beat does not read, two for a page whose beat reads the staff shell too (the shell's and the page's). */
  readsPerBeat: 1 | 2;
  /**
   * How the re-read is lost. `read`: that one GET is cut off and everything
   * else arrives. `line`: the browser is offline — nothing is intercepted, so
   * the failure is the browser's own.
   */
  cut: "read" | "line";
  /** Changes what the server would answer, once the page can no longer read it. */
  change: () => Promise<void>;
  /** What must still stand after a lost beat: the cards as they were before the change, what is open, what was typed. */
  kept: () => Promise<void>;
  /** What the page shows once a beat arrives again. */
  refreshed: () => Promise<void>;
}

/**
 * Walks an open, settled page through two lost beats and one that arrives:
 * the line drops, the server's answer changes behind it, two beats pass with
 * the page as it was, and the beat after the line is back shows the change.
 * The page must already show what `kept` looks for. Leaves the line up and
 * the read free.
 */
export async function walkLostPageRereads(page: Page, walk: PageRereadWalk): Promise<void> {
  const errors = walk.errors ?? jaCommon.error;
  const isRead = (url: string) => new URL(url).pathname === walk.readPath;
  let lost = 0;
  let arrived = 0;
  let cutting = false;
  const onFailed = (request: { url(): string; method(): string }) => {
    if (request.method() === "GET" && isRead(request.url())) lost += 1;
  };
  const onResponse = (response: {
    url(): string;
    ok(): boolean;
    request(): { method(): string };
  }) => {
    if (response.request().method() === "GET" && isRead(response.url()) && response.ok()) {
      arrived += 1;
    }
  };
  page.on("requestfailed", onFailed);
  page.on("response", onResponse);
  const matchesRead = (url: URL) => url.pathname === walk.readPath;
  if (walk.cut === "read") {
    await page.route(matchesRead, async (route) => {
      if (cutting && route.request().method() === "GET") await route.abort("failed");
      else await route.continue();
    });
  }

  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  // The code read ahead after the document settles is off the wire before the line drops.
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => {
    (window as MarkedWindow).__pageRereadDocument = true;
  });
  // Nothing on the page says anything: the alerts and toasts that stood before the line dropped are all that
  // stand after. A part left open on the page — a card's picker, a panel, the settings — is re-read by the same
  // beat; with the whole line down its own read is lost too, and it keeps what it shows without a word.
  const alerts = page.locator('[role="alert"]');
  const toasts = page.getByTestId("toast");
  const alertsBefore = await alerts.count();
  const toastsBefore = await toasts.count();
  const pageKept = async () => {
    await expect(alerts).toHaveCount(alertsBefore);
    await expect(toasts).toHaveCount(toastsBefore);
    await expect(page.getByTestId("send-failed")).toHaveCount(0);
    await expect(page.getByText(errors.loadFailed)).toHaveCount(0);
    await expect(page.getByRole("link", { name: errors.backHome })).toHaveCount(0);
    expect(await page.evaluate(() => (window as MarkedWindow).__pageRereadDocument === true)).toBe(
      true,
    );
  };

  /** Move the page's clock one beat at a time until `seen()` has counted one whole beat's reads past `floor`. */
  const beatUntil = async (seen: () => number, floor: number): Promise<void> => {
    for (let attempt = 0; attempt < BEAT_TRIES; attempt += 1) {
      await page.clock.fastForward(walk.beatMs);
      const counted = await expect
        .poll(seen, { timeout: BEAT_LOOK_MS })
        .toBeGreaterThanOrEqual(floor + walk.readsPerBeat)
        .then(
          () => true,
          () => false,
        );
      if (counted) return;
    }
    throw new Error(`no re-read of ${walk.readPath} was seen in ${BEAT_TRIES} beats`);
  };

  // The line drops (or that one read does), and what the server would answer changes behind it.
  if (walk.cut === "line") await page.context().setOffline(true);
  else cutting = true;
  // A beat that read the page while it was being set up arrived before the cut, and is not the walk's.
  const arrivedBeforeCut = arrived;
  await walk.change();

  // Two beats pass: the page is as it was before the change.
  for (let beat = 0; beat < 2; beat += 1) {
    await beatUntil(() => lost, lost);
    await pageKept();
    await walk.kept();
  }
  expect(arrived).toBe(arrivedBeforeCut);

  // The line is back: the next beat reads, and the page shows what arrived.
  if (walk.cut === "line") await page.context().setOffline(false);
  else cutting = false;
  await beatUntil(() => arrived, arrived);
  await walk.refreshed();
  await pageKept();

  page.off("requestfailed", onFailed);
  page.off("response", onResponse);
  if (walk.cut === "read") await page.unroute(matchesRead);
}

/**
 * The other side of the same line (D-295): a load made by MOVING to a page
 * still fails into the error screen. Cuts the destination's read, presses
 * `move`, and looks for the screen.
 */
export async function expectMoveStillFails(
  page: Page,
  walk: { errors?: typeof jaCommon.error; readPath: string; move: () => Promise<void> },
): Promise<void> {
  const matchesRead = (url: URL) => url.pathname === walk.readPath;
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.waitForLoadState("networkidle");
  await page.route(matchesRead, async (route) => {
    if (route.request().method() === "GET") await route.abort("failed");
    else await route.continue();
  });
  await walk.move();
  const errors = walk.errors ?? jaCommon.error;
  await expect(page.getByText(errors.loadFailed)).toBeVisible();
  await page.unroute(matchesRead);
}
