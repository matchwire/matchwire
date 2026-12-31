import { expect, type Page, type Request } from "@playwright/test";

/**
 * A slow in-page read should set `aria-busy` and show `tab-pending` only after 200 ms.
 * Delay it beyond that budget and the 150 ms navigation grace to prove the full-screen
 * indicator never appears. Count transitions with a mutation observer because polling can
 * miss a brief flash. Fast reads should show neither indicator.
 */

/** Twice the navigation scrim's 150ms grace (`navigation-progress.tsx`). */
const TAB_READ_DELAY_MS = 300;

/**
 * The panel budget the `tab-pending` face waits out (`panel-latency.ts`
 * `PANEL_LATENCY_BUDGET_MS`): the undelayed control round can promise "no
 * face" only when its slowest lens read stayed under it — on a slow lane a
 * real read past 200ms shows the face for a true reason. The face's clock
 * runs from the press to the data landing, longer than the network span this
 * helper measures, so the claim is made only with 50ms of headroom.
 */
const PENDING_BUDGET_MS = 200;
const PENDING_CLAIM_HEADROOM_MS = 50;

/**
 * The URL lenses a same-route move rewrites: a tab, a pager's page (the
 * decisions log's `logPage`, the job's ended lens's `endedPage`), the jobs
 * owner lens.
 */
const LENS_PARAMS = ["tab", "page", "logPage", "endedPage", "owner"];

/**
 * A loader read a lens move carries: the route's `.data` naming at least one
 * lens parameter, or the `.data` of the page's own pathname — the move back to
 * a default lens (`/jobs`, `/messages`, `/evaluation-requests`) carries no
 * parameter at all, and its read must answer late like the others.
 */
function isLensRead(pathname: string, url: URL): boolean {
  if (!url.pathname.endsWith(".data")) return false;
  return (
    url.pathname === `${pathname}.data` || LENS_PARAMS.some((name) => url.searchParams.has(name))
  );
}

/** The predicate installed on each page, so `undelayTabReads` removes the same one. */
const installed = new WeakMap<Page, (url: URL) => boolean>();

/**
 * From here on, every lens read answers `TAB_READ_DELAY_MS` late. Call it on
 * the page whose lenses the walk moves (its pathname is read now).
 */
export async function delayTabReads(page: Page): Promise<void> {
  const pathname = new URL(page.url()).pathname;
  const predicate = (url: URL) => isLensRead(pathname, url);
  installed.set(page, predicate);
  await page.route(predicate, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, TAB_READ_DELAY_MS));
    await route.continue();
  });
}

/** Stop delaying lens reads (the undelayed control round). */
export async function undelayTabReads(page: Page): Promise<void> {
  const predicate = installed.get(page);
  if (predicate === undefined) return;
  await page.unroute(predicate);
  installed.delete(page);
}

export interface TabMoveCounts {
  /** `navigation-progress` appearances. */
  scrims: number;
  /** `tab-pending` appearances. */
  pending: number;
  /** Commits in which the lens container said `aria-busy="true"`. */
  busy: number;
  /** Commits in which a trigger was `disabled` while the container was busy. */
  disabledWhileBusy: number;
  /**
   * Commits in which a link trigger gained `aria-current="page"` while the
   * document's URL still named another lens — the underline moved before
   * the read landed (the `LinkTabs` faces; a Radix rail says `aria-selected`
   * and never counts here).
   */
  underlineFirst: number;
  /**
   * Where each `tab-pending` face stood the instant it appeared: its seat's
   * top edge in viewport pixels and the viewport's height — the seat follows
   * the viewport (D-242), so a pager pressed below the fold still shows the
   * face on screen (`top` under the shell's header and above `viewportHeight`).
   */
  pendingBoxes: { top: number; viewportHeight: number }[];
  /**
   * The slowest lens read of the round, in ms from request start to the
   * response's end (the driver's `request.timing()`), so a control round can
   * tell a face drawn for a slow read from a face drawn for no reason.
   */
  slowestLensReadMs: number;
}

export interface TabMoveObserverOptions {
  /** The lens container whose `aria-busy` is counted (default: the decisions panel). */
  busyTestId?: string;
  /** The triggers whose `disabled` is checked while busy (default: Radix tabs). */
  triggerSelector?: string;
}

declare global {
  interface Window {
    __tabMoveCounts?: TabMoveCounts;
  }
}

const EMPTY_COUNTS: TabMoveCounts = {
  scrims: 0,
  pending: 0,
  busy: 0,
  disabledWhileBusy: 0,
  underlineFirst: 0,
  pendingBoxes: [],
  slowestLensReadMs: 0,
};

/** The driver-side read timings per page: the slowest lens read since the last reset, on the pathname last installed. */
interface ReadRound {
  ms: number | null;
  pathname: string;
  pending: Map<Request, number | null>;
  unmeasured: boolean;
}
const slowestRead = new WeakMap<Page, ReadRound>();

async function settledReadRound(page: Page): Promise<ReadRound> {
  const slot = slowestRead.get(page);
  if (slot === undefined) throw new Error("Tab move read observer is not installed");
  await expect.poll(() => slot.pending.size, { message: "all lens reads finished" }).toBe(0);
  expect(slot.unmeasured, "every lens read has a measured terminal timing").toBe(false);
  return slot;
}

/**
 * Install counters once after hydration. Read the current object on every observation so
 * resets remain visible. A real navigation loses the counters and must fail the check.
 */
export async function installTabMoveObservers(
  page: Page,
  options: TabMoveObserverOptions = {},
): Promise<void> {
  const pathname = new URL(page.url()).pathname;
  const existing = slowestRead.get(page);
  if (existing === undefined) {
    const slot: ReadRound = { ms: null, pathname, pending: new Map(), unmeasured: false };
    slowestRead.set(page, slot);
    page.on("request", (request) => {
      if (isLensRead(slot.pathname, new URL(request.url()))) slot.pending.set(request, null);
    });
    page.on("response", (response) => {
      const request = response.request();
      if (slot.pending.has(request)) slot.pending.set(request, response.status());
    });
    page.on("requestfinished", (request) => {
      if (!slot.pending.delete(request)) return;
      const { responseEnd } = request.timing();
      if (!Number.isFinite(responseEnd) || responseEnd < 0) slot.unmeasured = true;
      else slot.ms = Math.max(slot.ms ?? 0, responseEnd);
    });
    page.on("requestfailed", (request) => {
      const status = slot.pending.get(request);
      if (!slot.pending.delete(request)) return;
      const { responseStart, responseEnd } = request.timing();
      // A consumed router stream can be canceled after its data has landed.
      // Chromium still reports its terminal timing; this is not a zero or an
      // omitted sample. The caller separately asserts URL, panel and data landing.
      if (
        request.failure()?.errorText === "net::ERR_ABORTED" &&
        status !== undefined &&
        status !== null &&
        status >= 200 &&
        status < 300 &&
        Number.isFinite(responseStart) &&
        responseStart >= 0 &&
        Number.isFinite(responseEnd) &&
        responseEnd >= responseStart
      ) {
        slot.ms = Math.max(slot.ms ?? 0, responseEnd);
      } else {
        slot.unmeasured = true;
      }
    });
  } else {
    // A later install (another route on the same page) measures that route's reads.
    await settledReadRound(page);
    existing.pathname = pathname;
    existing.ms = null;
    existing.unmeasured = false;
  }
  await page.evaluate(
    ({ busyTestId, triggerSelector, empty }) => {
      window.__tabMoveCounts = { ...empty, pendingBoxes: [] };
      const matches = (node: HTMLElement, selector: string) =>
        node.matches(selector) || node.querySelector(selector) !== null;
      const observer = new MutationObserver((records) => {
        const counts = window.__tabMoveCounts;
        if (counts === undefined) return;
        for (const record of records) {
          if (record.type === "attributes") {
            const target = record.target as HTMLElement;
            if (
              record.attributeName === "aria-busy" &&
              target.getAttribute("data-testid") === busyTestId &&
              target.getAttribute("aria-busy") === "true"
            ) {
              counts.busy += 1;
              if (document.querySelector(`${triggerSelector}[disabled]`) !== null) {
                counts.disabledWhileBusy += 1;
              }
            }
            if (
              record.attributeName === "aria-current" &&
              target.getAttribute("aria-current") === "page" &&
              target.matches(triggerSelector) &&
              target instanceof HTMLAnchorElement &&
              new URL(target.href).search !== window.location.search
            ) {
              counts.underlineFirst += 1;
            }
            continue;
          }
          for (const node of record.addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            if (matches(node, '[data-testid="navigation-progress"]')) counts.scrims += 1;
            if (matches(node, '[data-testid="tab-pending"]')) {
              counts.pending += 1;
              const seat = node.matches('[data-testid="tab-pending"]')
                ? node
                : node.querySelector<HTMLElement>('[data-testid="tab-pending"]');
              if (seat !== null) {
                counts.pendingBoxes.push({
                  top: seat.getBoundingClientRect().top,
                  viewportHeight: window.innerHeight,
                });
              }
            }
          }
        }
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["aria-busy", "aria-current"],
      });
    },
    {
      busyTestId: options.busyTestId ?? "decisions-tab-panel",
      triggerSelector: options.triggerSelector ?? '[role="tab"]',
      empty: EMPTY_COUNTS,
    },
  );
}

/** Reset the counters between rounds on the same page (in place: the observer keeps writing to the same object). */
export async function resetTabMoveCounts(page: Page): Promise<void> {
  const slot = await settledReadRound(page);
  await page.evaluate((empty) => {
    const current = window.__tabMoveCounts;
    if (current === undefined) {
      window.__tabMoveCounts = { ...empty, pendingBoxes: [] };
      return;
    }
    Object.assign(current, empty, { pendingBoxes: [] });
  }, EMPTY_COUNTS);
  expect(slot.pending.size, "no lens read started while resetting counters").toBe(0);
  slot.ms = null;
  slot.unmeasured = false;
}

/** Read the counters; `undefined` means a true navigation reset the page. */
export async function readTabMoveCounts(page: Page): Promise<TabMoveCounts | undefined> {
  const slot = await settledReadRound(page);
  const counts = await page.evaluate(() => window.__tabMoveCounts);
  if (counts === undefined) return undefined;
  expect(slot.pending.size, "no lens read started while reading counters").toBe(0);
  expect(slot.unmeasured, "every lens read has a measured terminal timing").toBe(false);
  if (slot.ms === null) throw new Error("No completed lens read was measured in this round");
  return { ...counts, slowestLensReadMs: slot.ms };
}

/**
 * The control round's claim about the face: with no delay, the moves show
 * no `tab-pending` — asserted when the round's slowest lens read stayed under
 * the panel budget, and left unsaid when a read on this lane was slower (the
 * face then stood for a true wait; `scrims` and `disabledWhileBusy` carry the
 * round regardless). The counters must exist either way.
 */
export function expectNoPendingUnderBudget(counts: TabMoveCounts | undefined): void {
  expect(counts).toBeDefined();
  if (counts === undefined) return;
  if (counts.slowestLensReadMs < PENDING_BUDGET_MS - PENDING_CLAIM_HEADROOM_MS) {
    expect(counts.pending).toBe(0);
  }
}
