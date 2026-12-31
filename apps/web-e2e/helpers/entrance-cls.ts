import { type BrowserContext, expect, type Page } from "@playwright/test";

/**
 * Reads for the entrance frame's arrival. The frame centers its
 * card vertically, so a first paint that falls inside the card draws it short
 * and moves it up when the rest of the document arrives. On an unthrottled
 * machine the whole document is parsed before the first paint; under a mobile
 * network it arrives over tens of milliseconds and the paint falls inside the
 * card on almost every load. So the reads emulate that network (CDP) and
 * count `layout-shift` entries; the fix holds the first paint until the frame's
 * end marker has been parsed, and the count must be zero.
 */

/**
 * Lighthouse's mobile network preset (`mobileSlow4G`): RTT 150ms, 1,638.4kbps
 * down, 675kbps up — in bytes per second, as CDP takes them.
 */
export const SLOW_4G = {
  latency: 150,
  downloadThroughput: (1638.4 * 1000) / 8,
  uploadThroughput: (675 * 1000) / 8,
} as const;

/** The phone viewport the phenomenon was measured at. */
export const ENTRANCE_VIEWPORT = { width: 412, height: 823 } as const;

/** The id of the frame's end marker (`ENTRANCE_END_ID` in apps/web). */
export const ENTRANCE_END_ID = "entrance-end";

export interface LayoutShift {
  value: number;
  startTime: number;
  /** `TAG.class` of each shifted node, the previous height and the current one. */
  sources: { node: string; previousHeight: number; currentHeight: number }[];
}

type ShiftWindow = Window & { __mwLayoutShifts?: LayoutShift[] };

/** Throttle the page's network to the slow-4G preset through CDP (Chromium only). */
export async function throttleToSlow4g(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, ...SLOW_4G });
}

/**
 * Record every `layout-shift` entry of every document the context opens, from
 * before the first script runs (`buffered` also catches the ones before the
 * observer is installed).
 */
export async function recordLayoutShifts(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const w = window as ShiftWindow;
    w.__mwLayoutShifts = [];
    type Shift = PerformanceEntry & {
      value: number;
      sources?: {
        node: Element | null;
        previousRect: DOMRectReadOnly;
        currentRect: DOMRectReadOnly;
      }[];
    };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Shift[]) {
        w.__mwLayoutShifts?.push({
          value: entry.value,
          startTime: entry.startTime,
          sources: (entry.sources ?? []).map((source) => ({
            node: source.node
              ? `${source.node.tagName}.${String(source.node.className ?? "").slice(0, 80)}`
              : "",
            previousHeight: source.previousRect.height,
            currentHeight: source.currentRect.height,
          })),
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
}

/** The shifts recorded so far, after the pending frames have been delivered. */
export async function readLayoutShifts(page: Page): Promise<LayoutShift[]> {
  return await page.evaluate(async () => {
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await frame();
    await frame();
    return (window as ShiftWindow).__mwLayoutShifts ?? [];
  });
}

/**
 * Open `path` as a document `loads` times on the slow-4G network and expect no
 * `layout-shift` entry on any of them. Every load is counted, the first one
 * included: it fills the cache, and from the second load on only the document
 * itself travels over the throttled line, which is the condition the shift was
 * measured under (20 of 20 loads on the tree before the fix).
 */
export async function expectEntranceDrawnWithoutShift(
  page: Page,
  path: string,
  loads: number,
): Promise<void> {
  await throttleToSlow4g(page);
  const shifted: { load: number; shifts: LayoutShift[] }[] = [];
  for (let load = 1; load <= loads; load++) {
    await page.goto(path, { waitUntil: "load" });
    // The entrance stamps `data-hydrated` once React attached; a cold
    // throttled load pulls the client bundle through the slow line first.
    await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true", {
      timeout: 60_000,
    });
    const shifts = await readLayoutShifts(page);
    if (shifts.length > 0) shifted.push({ load, shifts });
  }
  expect(shifted, `${path}: layout shifts across ${loads} loads`).toEqual([]);
}

/**
 * The fallback for a browser that does not honour `rel="expect"` (R2): serve
 * the real document cut right after the card's title — the parser's end falls
 * inside the card, the marker never arrives — and read the card as invisible
 * while it still takes its space, the utility row above it visible. This is a
 * read of the selector in Chromium (the marker absent, the rule matches, the
 * card keeps its box), not a measurement of Safari's or Firefox's own partial
 * paint; those browsers are not in the suite.
 */
export async function expectCardHiddenWhileFrameIncomplete(
  page: Page,
  path: string,
): Promise<void> {
  const pathname = new URL(path, "http://entrance").pathname;
  const isDocument = (url: URL) => url.pathname === pathname;
  await page.route(isDocument, async (route) => {
    if (route.request().resourceType() !== "document") return route.continue();
    const html = await (await route.fetch()).text();
    const card = html.indexOf("data-entrance-card");
    expect(card, "the card").toBeGreaterThan(-1);
    // The card's title is its first heading at whatever level the face
    // gives it (an entrance card is its face's h1); cut right after it.
    const titleClose = /<\/h[1-6]>/.exec(html.slice(card));
    const title = titleClose === null ? -1 : card + titleClose.index;
    expect(title, "the card's title").toBeGreaterThan(card);
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body: html.slice(0, title + (titleClose?.[0].length ?? 0)),
    });
  });
  await page.goto(path, { waitUntil: "load" });
  const cut = await page.evaluate((id) => {
    const card = document.querySelector("[data-entrance-card]") as HTMLElement;
    const pill = document.querySelector('[data-testid="theme-pill"]') as HTMLElement;
    return {
      marker: document.getElementById(id) !== null,
      card: getComputedStyle(card).visibility,
      cardTakesSpace: card.getBoundingClientRect().height > 0,
      pill: getComputedStyle(pill).visibility,
      pillOnScreen: pill.getBoundingClientRect().width > 0,
    };
  }, ENTRANCE_END_ID);
  expect(cut).toEqual({
    marker: false,
    card: "hidden",
    cardTakesSpace: true,
    pill: "visible",
    pillOnScreen: true,
  });
  await page.unroute(isDocument);

  await page.goto(path, { waitUntil: "load" });
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  await expect(page.locator("[data-entrance-card]")).toBeVisible();
  expect(
    await page.evaluate(
      () => getComputedStyle(document.querySelector("[data-entrance-card]") as Element).visibility,
    ),
  ).toBe("visible");
}
