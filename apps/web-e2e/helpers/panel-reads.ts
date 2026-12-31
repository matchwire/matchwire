import { expect, type Page } from "@playwright/test";

/**
 * The decision walks' grip on READ LATENCY. Both of the walks' flagship
 * numbers — zero `navigation-progress` scrims, zero `panel-pending` faces —
 * are clock contracts of the product (the scrim's 150ms grace, the panel's
 * 200ms budget). Left to the wall clock they assert "the server happened to
 * be fast", and a loaded runner reddens them with no product change. The
 * walks therefore take the read latency into their own hands, in both
 * directions:
 *
 * - `delayResidentReads` makes every read the panel keeps RESIDENT slow —
 *   twice the scrim's grace — before the deciding starts. "Zero scrims" then
 *   says what the product promises: a decision's selection-only move carries
 *   no read, however slow the reads are — a read still in flight at the
 *   decision returns first, then the move. A navigation that carries even one
 *   resident read shows the scrim on EVERY decision under this delay, and the
 *   walks that press without waiting for the warm state make that read the
 *   previous decision's own re-read.
 * - `prepareColdPanelOpen` makes the one COLD open (the first) instant, so
 *   "zero pending faces" says: a cold open inside the budget shows no progress
 *   face. A cold open waits on two things — the detail read, and the detail
 *   route's code (a fetcher's first read of a route settles only once that
 *   route's modules have loaded) — and both are made ready. How the code is
 *   made ready depends on how the walk opens the panel, because nothing here
 *   may lean on the browser's HTTP cache: Playwright switches it off for a
 *   page that has a route registered, and both helpers register one. A walk
 *   that opens from a link stays in its document, so the code is imported
 *   into that document. A walk that opens by loading a document (the staff
 *   panel's only entrance is its deep link) loses everything the old document
 *   imported: the next document imports the code itself and its app starts
 *   only once that code is in it. And that document hands the panel the
 *   prepared body itself: there the app reads the role's routes ahead once
 *   the document's own reads are back and it is idle, a request per file, and
 *   every request of a page with a route registered is reported to this
 *   process — an answer given from here stands behind whatever this process
 *   is doing at that moment. The over-budget side is the fake-timer test's
 *   (`list-detail-panel.test.tsx`).
 *
 * Only the reads are gripped — never the page clock: the fetcher budget, the
 * toasts and the focus returns keep running on real time.
 */

/** Twice the navigation scrim's 150ms grace (`navigation-progress.tsx`). */
const RESIDENT_READ_DELAY_MS = 300;

/**
 * How long a prepared open waits for what it needs from the page. Without the
 * page's manifest it stops there. Without the route's code in the next
 * document it lets that document's app start regardless: a walk whose open
 * went wrong fails on its own assertions, not on something left waiting.
 */
const PREPARED_WAIT_MS = 10_000;

/** A read the decision panel keeps resident: a `_panel=1` detail read or the job reference. */
function isResidentRead(url: URL): boolean {
  if (!url.pathname.endsWith(".data")) return false;
  return (
    url.searchParams.get("_panel") === "1" || /^\/jobs\/[^/]+\/reference\.data$/.test(url.pathname)
  );
}

/** Delay every resident read by twice the grace period for the progress indicator. */
export async function delayResidentReads(page: Page): Promise<void> {
  await page.route(isResidentRead, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, RESIDENT_READ_DELAY_MS));
    // A read the page dropped while it waited here has nothing to continue.
    await route.continue().catch(() => {});
  });
}

/**
 * From here on, every resident read stays out until the walk calls the hand
 * this returns, and answers at once from then on: for a walk whose point is
 * what a hand does WHILE such a read is out, with no clock in it.
 */
export async function holdResidentReads(page: Page): Promise<() => void> {
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(isResidentRead, async (route) => {
    await released;
    // A read the page dropped while it waited here has nothing to continue.
    await route.continue().catch(() => {});
  });
  return release;
}

/**
 * What {@link prepareColdPanelOpen} hands back, to assert after the open, in
 * the document the panel opened in. `answered()`: the panel's first read met
 * the prepared answer — a caller whose `panelHref` is not the URL the panel
 * reads (a moved route, a stale spelling) waits for a request that never comes
 * and would otherwise pass as an ordinary cold read. `codeHeld()`:
 * the detail route's code was in the document when that answer was given —
 * otherwise the open went on waiting for it, and a progress face after it
 * measures this helper, not the budget.
 */
export interface ColdPanelOpen {
  answered(): Promise<boolean>;
  codeHeld(): Promise<boolean>;
}

/**
 * How the walk opens the panel: from a link in the document it is on, or by
 * loading a document whose URL carries the panel.
 */
export type ColdPanelOpening = "in-page" | "document-load";

interface ManifestRoute {
  module: string;
  clientActionModule?: string;
  clientLoaderModule?: string;
  clientMiddlewareModule?: string;
  hydrateFallbackModule?: string;
}

interface CodeWindow {
  __reactRouterManifest?: {
    entry: { module: string };
    /** The dev server's only: the module that prepares a document for its component modules. */
    hmr?: { runtime: string };
    routes: Record<string, ManifestRoute | undefined>;
  };
  /** Per route id, on this machine's wall clock: when its code was in the document. */
  __coldPanelCode?: Record<string, { heldAt?: number } | undefined>;
  /** Per route id, on the same clock: when the document gave its panel the prepared answer. */
  __coldPanelRead?: Record<string, { answeredAt?: number } | undefined>;
}

interface RouteCode {
  origin: string;
  routeId: string;
  /** What the document must have run before any route's module: nothing on a built app. */
  first: string[];
  modules: string[];
}

/**
 * Runs in the page: import every file the router loads for the route and
 * stamp the route once all of them are in the document. A failed import
 * leaves the route unstamped and answers `false`.
 */
function importRouteCode({ origin, routeId, first, modules }: RouteCode): Promise<boolean> {
  // An init script also runs in documents of other origins (`about:blank`).
  if (window.location.origin !== origin) return Promise.resolve(false);
  const scope = window as CodeWindow;
  const asked: { heldAt?: number } = {};
  scope.__coldPanelCode = { ...scope.__coldPanelCode, [routeId]: asked };
  return first
    .reduce((ran, href) => ran.then(() => import(href)), Promise.resolve())
    .then(() => Promise.all(modules.map((href) => import(href))))
    .then(
      () => {
        asked.heldAt = Date.now();
        return true;
      },
      () => false,
    );
}

interface PreparedRead {
  origin: string;
  routeId: string;
  /** The read's path; with `_panel=1` it is the panel's read of the target. */
  pathname: string;
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Runs first in the next document: its first panel read of the target is
 * handed the prepared body at once, and stamped. The read itself still goes
 * out, as the app sent it — the walks count their requests — and its answer is
 * dropped.
 */
function answerFirstRead({ origin, routeId, pathname, status, headers, body }: PreparedRead): void {
  if (window.location.origin !== origin) return;
  const scope = window as CodeWindow;
  const read: { answeredAt?: number } = {};
  scope.__coldPanelRead = { ...scope.__coldPanelRead, [routeId]: read };
  const send = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const prepared =
      read.answeredAt === undefined &&
      url.pathname === pathname &&
      url.searchParams.get("_panel") === "1";
    if (!prepared) return send(input, init);
    read.answeredAt = Date.now();
    send(input, init)
      .then((response) => response.arrayBuffer())
      .catch(() => {});
    return Promise.resolve(new Response(body, { status, headers }));
  };
}

/**
 * Read `panelHref` (a `panelFetchHref` value: the canonical detail URL plus
 * `_panel=1`) ahead of time, and answer the panel's FIRST read of it with that
 * very body, at once; have the detail route's code in the document the panel
 * opens in, too. For an `"in-page"` open the code is imported now and the
 * answer is given on the wire. For a `"document-load"` open the next document
 * imports the code before its app starts, and gives the answer itself.
 * `routeId` is the detail route's manifest id — a fetcher read asks single
 * fetch for that one route. Call on an app page that has loaded, before the
 * open: the next request for the app's entry file is taken for the next
 * document's.
 */
export async function prepareColdPanelOpen(
  page: Page,
  panelHref: string,
  routeId: string,
  opening: ColdPanelOpening = "in-page",
): Promise<ColdPanelOpen> {
  const target = new URL(panelHref, "http://e2e.invalid");
  const dataUrl = `${target.pathname}.data${target.search}&_routes=${encodeURIComponent(routeId)}`;
  const answer = await page.request.get(dataUrl);
  expect(answer.ok(), `the ahead-of-time panel read ${dataUrl}`).toBe(true);
  // The files the router imports for a route: its module (which brings its
  // own static imports) and the client exports the build split out of it. The
  // manifest is on the page once its own script has run — waited for, since a
  // walk may arrive here on the server's HTML alone.
  const manifest = await page
    .waitForFunction(
      (id) => {
        const held = (window as CodeWindow).__reactRouterManifest;
        const route = held?.routes[id];
        if (held === undefined || route === undefined) return null;
        const files = [
          route.module,
          route.clientActionModule,
          route.clientLoaderModule,
          route.clientMiddlewareModule,
          route.hydrateFallbackModule,
        ].filter((href): href is string => typeof href === "string");
        return {
          modules: files,
          entry: held.entry.module,
          first: held.hmr === undefined ? [] : [held.hmr.runtime],
        };
      },
      routeId,
      { timeout: PREPARED_WAIT_MS },
    )
    .catch(() => {
      throw new Error(`no manifest route ${routeId}`);
    });
  const { modules, entry, first } = (await manifest.jsonValue()) as {
    modules: string[];
    entry: string;
    first: string[];
  };
  await manifest.dispose();
  const origin = new URL(page.url()).origin;
  const code: RouteCode = { origin, routeId, first, modules };
  const readPath = `${target.pathname}.data`;
  if (opening === "document-load") {
    const imports = await page.addInitScript(importRouteCode, code);
    const answers = await page.addInitScript(answerFirstRead, {
      origin,
      routeId,
      pathname: readPath,
      status: answer.status(),
      headers: { "content-type": answer.headers()["content-type"] ?? "text/x-script" },
      body: await answer.text(),
    });
    // The app starts from its entry file, and the panel asks for its first
    // read as the app hydrates: the next document's entry waits here until
    // that document says the route's code is in it — before the app exists,
    // so outside every clock the app keeps. A document that never asked for
    // the code is not waited for; `codeHeld()` then says so. Both scripts are
    // for that one document: they are taken off once it has run them.
    let started = false;
    await page.route(
      (url) => url.pathname === entry,
      async (route) => {
        if (!started) {
          started = true;
          await page
            .waitForFunction(
              (id) => {
                const asked = (window as CodeWindow).__coldPanelCode?.[id];
                return asked === undefined || asked.heldAt !== undefined;
              },
              routeId,
              { timeout: PREPARED_WAIT_MS },
            )
            .catch(() => {});
          await Promise.all([imports.dispose(), answers.dispose()]);
        }
        await route.fallback();
      },
    );
    const stamps = () =>
      page.evaluate((id) => {
        const scope = window as CodeWindow;
        return {
          heldAt: scope.__coldPanelCode?.[id]?.heldAt,
          answeredAt: scope.__coldPanelRead?.[id]?.answeredAt,
        };
      }, routeId);
    // `started`: the entry was held and the scripts taken off. A document
    // whose entry never came this way still carries them.
    return {
      answered: async () => started && (await stamps()).answeredAt !== undefined,
      codeHeld: async () => {
        const { heldAt, answeredAt } = await stamps();
        return started && heldAt !== undefined && answeredAt !== undefined && heldAt <= answeredAt;
      },
    };
  }
  expect(await page.evaluate(importRouteCode, code), `the code of ${routeId}`).toBe(true);
  const body = await answer.body();
  const headers = answer.headers();
  // The route stays registered for the page's life and falls through after its
  // one answer: removing a page's last route (`times: 1`) switches request
  // interception off, and a request paused at that instant — the detail
  // route's own module chunk, right behind this read — is never resumed.
  let answered = false;
  await page.route(
    (url) => url.pathname === readPath && url.searchParams.get("_panel") === "1",
    async (route) => {
      if (answered) {
        await route.fallback();
        return;
      }
      answered = true;
      await route.fulfill({ status: answer.status(), headers, body });
    },
  );
  // The code was imported before the route was registered.
  return { answered: async () => answered, codeHeld: async () => true };
}
