import type { Page, Request } from "@playwright/test";

/**
 * A list page's own read, taken in hand: every GET of the page's loader
 * (`<pathname>.data`) stays out until the walk calls `release`, and each one
 * is counted as it starts and as it ends. No clock is in it: the walks that use this
 * are about what a hand does WHILE the read is out — a step or a close on the
 * panel is drawn at the press and leaves the read alone (D-383), another move
 * drops it and it is asked again (D-374) — however long the machine takes to
 * press.
 *
 * `letThrough` reads pass untouched first. A write made in the panel reads the
 * list once itself, and the panel's own move waits for that read whenever
 * another read was out at the answer (D-128): a walk that answers before the
 * read it is about — the refresh asked after the move — lets that one go.
 *
 * The page also counts the navigation scrim's appearances from the moment
 * this is installed (`navigation-progress`): a walk on the panel — its hands,
 * the ack's own move, a refresh asked again — never shows it, so the count
 * is read at the end, and is zero. What is counted is the scrim's node being
 * ADDED.
 */
export interface ListReads {
  /** Lets every read that is out go, and every later one pass at once. */
  release: () => void;
  /** GETs of the list's loader that started. */
  started: () => number;
  /** Those still out: started, and neither answered nor dropped. */
  out: () => number;
  /** `navigation-progress` appearances since the install. */
  scrims: () => Promise<number>;
}

export async function holdListReads(
  page: Page,
  pathname: string,
  { letThrough = 0 }: { letThrough?: number } = {},
): Promise<ListReads> {
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loader = `${pathname}.data`;
  const isListRead = (url: URL) => url.pathname === loader;
  let passed = 0;
  let started = 0;
  let ended = 0;
  const isCounted = (request: Request) =>
    request.method() === "GET" && isListRead(new URL(request.url()));
  page.on("request", (request) => {
    if (isCounted(request)) started += 1;
  });
  // How a read ended is not told apart: the browser can report an answered
  // read as failed when the move that follows its answer closes the
  // connection. A read the page dropped shows as one more read STARTED — the
  // refresh is asked again (D-374).
  page.on("requestfinished", (request) => {
    if (isCounted(request)) ended += 1;
  });
  page.on("requestfailed", (request) => {
    if (isCounted(request)) ended += 1;
  });
  await page.route(isListRead, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    if (passed < letThrough) {
      passed += 1;
      await route.continue().catch(() => {});
      return;
    }
    await released;
    // A read the page dropped while it waited here has nothing to continue.
    await route.continue().catch(() => {});
  });
  await page.evaluate(() => {
    const counter = window as { __listReadScrims?: number };
    counter.__listReadScrims = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          const selector = '[data-testid="navigation-progress"]';
          if (node.matches(selector) || node.querySelector(selector) !== null) {
            counter.__listReadScrims = (counter.__listReadScrims ?? 0) + 1;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  return {
    release,
    started: () => started,
    out: () => started - ended,
    scrims: async () =>
      await page.evaluate(() => (window as { __listReadScrims?: number }).__listReadScrims ?? -1),
  };
}
