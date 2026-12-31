import type { Page } from "@playwright/test";

/**
 * What the list-over-detail panel shows, recorded in the page with the page's
 * own clock, beside what the URL says. A person's step or close is drawn at
 * the press while the URL waits for the reads on their way back (D-383), and
 * the two are separated by those reads: a walk asserts their ORDER here, never
 * how long either took.
 *
 * The face is `closed` with no panel on the page, else the panel's position
 * text (`2/3`). Each change of it is one entry; each change of the URL's
 * `?panel=` is one entry. Installed once a document has hydrated, and gone
 * with that document.
 *
 * "A read is out" is asked of the router itself
 * (`window.__reactRouterDataRouter`), never of what the page has drawn: the
 * router moves ahead of React's commit.
 */
export interface PanelFace {
  /** Forget what was recorded so far: the next reading starts here. */
  mark: () => Promise<void>;
  /**
   * Since the mark: when the face first read `face`, when the URL's
   * `?panel=` first read `panel` (`null` = absent), and whether the face read
   * anything else after it first read `face`.
   */
  landing: (
    face: string,
    panel: string | null,
  ) => Promise<{ faceAt: number | null; urlAt: number | null; faceLeftAfter: boolean }>;
  /** The face right now. */
  now: () => Promise<string>;
  /** Reads the router shows in flight right now. */
  readsInFlight: () => Promise<number>;
  /**
   * Resolves once reads are on their way back with no move pending: a pass
   * is out, or a write was answered and is re-reading, and the router shows
   * a read in flight. A hand pressed now is drawn before the URL moves.
   */
  untilReadsAreOnTheirWayBack: () => Promise<void>;
}

interface FaceWindow {
  __panelFace?: {
    faces: { at: number; face: string }[];
    urls: { at: number; panel: string | null }[];
  };
  __reactRouterDataRouter?: {
    state: {
      revalidation: string;
      navigation: { state: string };
      fetchers: Map<string, { state: string; formMethod?: string }>;
    };
  };
}

export async function watchPanelFace(page: Page): Promise<PanelFace> {
  await page.evaluate(() => {
    const scope = window as FaceWindow;
    const record: NonNullable<FaceWindow["__panelFace"]> = { faces: [], urls: [] };
    scope.__panelFace = record;
    const faceNow = () => {
      const panel = document.querySelector('[data-testid="list-detail-panel"]');
      if (panel === null) return "closed";
      return document.querySelector('[data-testid="panel-position"]')?.textContent ?? "";
    };
    const panelNow = () => new URLSearchParams(window.location.search).get("panel");
    let face = faceNow();
    let panel = panelNow();
    const readFace = () => {
      const next = faceNow();
      if (next === face) return;
      face = next;
      record.faces.push({ at: performance.now(), face: next });
    };
    const readUrl = () => {
      const next = panelNow();
      if (next === panel) return;
      panel = next;
      record.urls.push({ at: performance.now(), panel: next });
    };
    new MutationObserver(readFace).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    for (const method of ["pushState", "replaceState"] as const) {
      const original = window.history[method].bind(window.history);
      window.history[method] = (...args: Parameters<History["pushState"]>) => {
        original(...args);
        readUrl();
      };
    }
    window.addEventListener("popstate", readUrl);
  });
  return {
    mark: async () => {
      await page.evaluate(() => {
        const record = (window as FaceWindow).__panelFace;
        if (record === undefined) throw new Error("the panel face is not watched in this document");
        record.faces.length = 0;
        record.urls.length = 0;
      });
    },
    landing: async (face, panel) =>
      await page.evaluate(
        ([wantedFace, wantedPanel]) => {
          const record = (window as FaceWindow).__panelFace;
          if (record === undefined) {
            throw new Error("the panel face is not watched in this document");
          }
          const faceIndex = record.faces.findIndex((entry) => entry.face === wantedFace);
          const url = record.urls.find((entry) => entry.panel === wantedPanel);
          return {
            faceAt: faceIndex === -1 ? null : (record.faces[faceIndex]?.at ?? null),
            urlAt: url?.at ?? null,
            faceLeftAfter: faceIndex !== -1 && faceIndex < record.faces.length - 1,
          };
        },
        [face, panel] as const,
      ),
    now: async () =>
      await page.evaluate(() => {
        const panel = document.querySelector('[data-testid="list-detail-panel"]');
        if (panel === null) return "closed";
        return document.querySelector('[data-testid="panel-position"]')?.textContent ?? "";
      }),
    readsInFlight: async () =>
      await page.evaluate(() => {
        const router = (window as FaceWindow).__reactRouterDataRouter;
        if (router === undefined) throw new Error("the page has no router");
        let count = 0;
        for (const fetcher of router.state.fetchers.values()) {
          if (fetcher.state !== "idle" && fetcher.formMethod === undefined) count += 1;
        }
        return count;
      }),
    untilReadsAreOnTheirWayBack: async () => {
      await page.waitForFunction(() => {
        const router = (window as FaceWindow).__reactRouterDataRouter;
        if (router === undefined || router.state.navigation.state !== "idle") return false;
        let rereading = router.state.revalidation !== "idle";
        let readOut = false;
        for (const fetcher of router.state.fetchers.values()) {
          if (fetcher.state === "idle") continue;
          if (fetcher.formMethod === undefined) readOut = true;
          else if (fetcher.state === "loading") rereading = true;
        }
        return rereading && readOut;
      });
    },
  };
}
