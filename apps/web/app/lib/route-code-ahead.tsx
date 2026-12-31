import { useContext, useEffect } from "react";
import { UNSAFE_DataRouterContext, UNSAFE_FrameworkContext, useMatches } from "react-router";

/**
 * The part of the framework's route manifest this module reads. `module` and
 * its companions are the hashed files a route's code is served as;
 * `hasDefaultExport` is written by the build for every route and says whether
 * the route has a page — the router's own types do not carry it.
 */
export interface RouteCodeManifest {
  entry: { module: string; imports: readonly string[] };
  routes: Readonly<Record<string, RouteCodeEntry | undefined>>;
}

interface RouteCodeEntry {
  parentId?: string;
  module: string;
  imports?: readonly string[];
  clientActionModule?: string;
  clientLoaderModule?: string;
  clientMiddlewareModule?: string;
}

function codeOf(route: RouteCodeEntry): string[] {
  return [
    route.module,
    ...(route.imports ?? []),
    route.clientActionModule,
    route.clientLoaderModule,
    route.clientMiddlewareModule,
  ].filter((href): href is string => typeof href === "string");
}

/** A route the build marked as having no page; an unmarked route is not one. */
function isPageless(route: RouteCodeEntry): boolean {
  return "hasDefaultExport" in route && route.hasDefaultExport === false;
}

/** What arrived with the document: the entry's files and the code of the routes on screen. */
function heldBy(manifest: RouteCodeManifest, shown: readonly string[]): Set<string> {
  const held = new Set([manifest.entry.module, ...manifest.entry.imports]);
  for (const id of shown) {
    const route = manifest.routes[id];
    if (route !== undefined) for (const href of codeOf(route)) held.add(href);
  }
  return held;
}

/**
 * The code files of every route without a page that the document does not
 * hold yet (docs/decisions/0261): what a part of a page reads or sends to —
 * a typeahead, the job switcher, the settings wires. The router fetches a
 * route's code on its first use and reloads the whole document when that
 * fetch fails, so a part first used while the line is down would otherwise
 * replace the app with the browser's own error page.
 *
 * `shown` are the route ids on screen; their code and the entry's arrived
 * with the document. A manifest whose routes carry no page mark yields
 * nothing: the reader never widens itself to every route.
 */
export function pagelessRouteCode(manifest: RouteCodeManifest, shown: readonly string[]): string[] {
  const held = heldBy(manifest, shown);
  const ahead = new Set<string>();
  for (const route of Object.values(manifest.routes)) {
    if (route === undefined || !isPageless(route)) continue;
    for (const href of codeOf(route)) if (!held.has(href)) ahead.add(href);
  }
  return [...ahead];
}

/** The two roles a signed-in person uses the app in. */
export type Role = "staff" | "candidate";

/**
 * A role's routes: everything under its layout, and the role's pages that
 * draw their own frame outside it — the decisions pages of both roles and
 * the candidate home. A send from a page of the role may go to any of them
 * (the staff home's reply posts to the staff decisions page), so the layout
 * alone is not the role. The routes test walks the route table and refuses a
 * root-level page that is sorted nowhere.
 */
export const ROLE_ROUTES: Readonly<
  Record<Role, { layout: string; outsideLayout: readonly string[] }>
> = {
  staff: {
    layout: "layouts/staff-shell",
    outsideLayout: ["routes/org-decisions", "routes/org-decision-detail"],
  },
  candidate: {
    layout: "layouts/candidate-shell",
    outsideLayout: ["routes/home", "routes/decisions", "routes/decision-detail"],
  },
};

/** `/` draws the entrance for a visitor and the home for a candidate: one route, two faces. */
const SHARED_WITH_ENTRANCE = "routes/home";

/** A route on screen: its id and what its loader answered. */
export interface ShownRoute {
  id: string;
  loaderData?: unknown;
}

function drawsCandidateHome(loaderData: unknown): boolean {
  return (
    typeof loaderData === "object" &&
    loaderData !== null &&
    "view" in loaderData &&
    loaderData.view === "candidate"
  );
}

/**
 * The role whose page is on screen, or `undefined` outside both: the sign-in
 * screens, the public pages, and `/` while it draws the entrance.
 */
export function roleOnScreen(shown: readonly ShownRoute[]): Role | undefined {
  for (const role of ["staff", "candidate"] as const) {
    const { layout, outsideLayout } = ROLE_ROUTES[role];
    for (const { id, loaderData } of shown) {
      if (id === layout) return role;
      if (!outsideLayout.includes(id)) continue;
      if (id !== SHARED_WITH_ENTRANCE || drawsCandidateHome(loaderData)) return role;
    }
  }
  return undefined;
}

function isUnder(manifest: RouteCodeManifest, route: RouteCodeEntry, layout: string): boolean {
  const seen = new Set<string>();
  for (let id = route.parentId; id !== undefined && !seen.has(id); ) {
    if (id === layout) return true;
    seen.add(id);
    id = manifest.routes[id]?.parentId;
  }
  return false;
}

/**
 * The code files of every route of `role` that the document does not hold
 * yet, pages included (docs/decisions/0261): with them in the browser's
 * cache, moving to a page of the same role not opened before, or sending to
 * one, lands where it lands once the page has been opened — the app's own
 * load-failed face, or the send-failed banner with what was typed kept.
 *
 * Like {@link pagelessRouteCode}, a manifest without the build's page mark
 * yields nothing.
 */
export function roleRouteCode(
  manifest: RouteCodeManifest,
  shown: readonly string[],
  role: Role,
): string[] {
  const routes = Object.entries(manifest.routes);
  if (!routes.some(([, route]) => route !== undefined && "hasDefaultExport" in route)) return [];
  const { layout, outsideLayout } = ROLE_ROUTES[role];
  const held = heldBy(manifest, shown);
  const ahead = new Set<string>();
  for (const [id, route] of routes) {
    if (route === undefined) continue;
    if (id !== layout && !outsideLayout.includes(id) && !isUnder(manifest, route, layout)) continue;
    for (const href of codeOf(route)) if (!held.has(href)) ahead.add(href);
  }
  return [...ahead];
}

/**
 * Whether the browser says its user wants less data used. Only the stated
 * preference counts: a slow line is the browser's estimate, and the people
 * on one are the people the read-ahead is for.
 */
function savesData(): boolean {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  return connection?.saveData === true;
}

/**
 * Fetches each file into the browser's HTTP cache — the assets are immutable,
 * so the router's later `import()` of the same URL is answered from it with
 * the line down. Deliberately not `<link rel="modulepreload">`: a preload
 * that fails stays in the document's module map as a failure, and the
 * `import()` that follows — even with the line back — rejects without a
 * request and reloads the document. A failed `fetch` leaves nothing behind:
 * the router fetches the file itself when a part needs it, as it did before.
 */
function readAhead(hrefs: readonly string[]): void {
  for (const href of hrefs) {
    fetch(href, { priority: "low" })
      .then((response) => response.arrayBuffer())
      .catch(() => {});
  }
}

/** What a document has read ahead: which sets, and every file asked for. */
interface Read {
  sets: Set<"pageless" | Role>;
  asked: Set<string>;
}

/** One record per document — keyed by its manifest — whatever remounts the root. */
const readByManifest = new WeakMap<RouteCodeManifest, Read>();

/** What is read of the router: whether it still has a read or a move of the page's own out. */
interface QuietRouter {
  readonly state: {
    readonly navigation: { readonly state: string };
    readonly revalidation: string;
    readonly fetchers: ReadonlyMap<string, { readonly state: string }>;
  };
  subscribe(listener: () => void): () => void;
}

/**
 * Whether the page still has something of its own out: a move, a re-read, or
 * a fetcher's read or send. Read off the router at the moment of asking, not
 * off a render: a fetcher read a part sends in the same commit as this resident
 * is not in the values that commit drew.
 */
function busy(router: QuietRouter | undefined): boolean {
  if (router === undefined) return false;
  const { navigation, revalidation, fetchers } = router.state;
  if (navigation.state !== "idle" || revalidation !== "idle") return true;
  for (const fetcher of fetchers.values()) if (fetcher.state !== "idle") return true;
  return false;
}

/**
 * The root's one resident that reads code ahead (docs/decisions/0261): after
 * the document's own load has finished, the router has none of the page's
 * reads or moves out, and the browser is idle, one low-priority request per
 * file. The router is asked again when the idle turn comes, so a read started
 * after the turn was asked for holds the read-ahead until it is back. Nothing
 * is rendered — the server's HTML and hydration are untouched. The dev server
 * compiles each module on request, so only a production build reads ahead.
 *
 * Two sets, each read once per document. {@link pagelessRouteCode}, wherever
 * the document is. {@link roleRouteCode} of the role on screen, the first
 * time the document shows a page of that role — signing in moves from a
 * screen outside both roles into one without a new document — and not at all
 * for a browser that asks to save data. The small set is asked for first: it
 * is what guards the parts of the page already open.
 */
export function RouteCodeAhead({ enabled = import.meta.env.PROD }: { enabled?: boolean }): null {
  const framework = useContext(UNSAFE_FrameworkContext);
  const router: QuietRouter | undefined = useContext(UNSAFE_DataRouterContext)?.router;
  const matches = useMatches();
  const manifest = framework?.manifest;
  const role = roleOnScreen(matches);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a set is read once per document — a later page of the same role adds nothing to read, so only the role on screen re-runs the effect.
  useEffect(() => {
    if (!enabled || manifest === undefined) return;
    const record = readByManifest.get(manifest) ?? { sets: new Set(), asked: new Set() };
    readByManifest.set(manifest, record);
    const wanted = role !== undefined && !savesData() ? role : undefined;
    const pending = () =>
      !record.sets.has("pageless") || (wanted !== undefined && !record.sets.has(wanted));
    if (!pending()) return;
    let idle: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      const shown = matches.map((match) => match.id);
      const hrefs: string[] = [];
      if (!record.sets.has("pageless")) {
        record.sets.add("pageless");
        hrefs.push(...pagelessRouteCode(manifest, shown));
      }
      if (wanted !== undefined && !record.sets.has(wanted)) {
        record.sets.add(wanted);
        hrefs.push(...roleRouteCode(manifest, shown, wanted));
      }
      const fresh = hrefs.filter((href) => !record.asked.has(href));
      for (const href of fresh) record.asked.add(href);
      readAhead(fresh);
    };
    let unsubscribe: (() => void) | undefined;
    // The idle turn: read, unless the page started a read or a move after it was asked for.
    const onIdle = () => {
      idle = undefined;
      timer = undefined;
      if (busy(router)) whenQuiet();
      else read();
    };
    const whenIdle = () => {
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(onIdle, { timeout: 2000 });
      } else timer = setTimeout(onIdle, 200);
    };
    // No upper bound: a read that never comes back is a line or a server that has stopped.
    const whenQuiet = () => {
      if (router === undefined || !busy(router)) {
        whenIdle();
        return;
      }
      unsubscribe = router.subscribe(() => {
        if (busy(router)) return;
        unsubscribe?.();
        unsubscribe = undefined;
        whenIdle();
      });
    };
    if (document.readyState === "complete") whenQuiet();
    else window.addEventListener("load", whenQuiet, { once: true });
    return () => {
      window.removeEventListener("load", whenQuiet);
      unsubscribe?.();
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, manifest, role, router]);
  return null;
}
