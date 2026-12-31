import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData, useRevalidator } from "react-router";
import { jaTestInstance } from "../i18n/test-instance";
import { shouldRevalidateIgnoringSelection } from "../lib/selection-revalidate";
import { keepThroughTimedReread } from "../lib/timed-reread";
import { useVanishingEntries, useVisibleRefresh } from "../lib/vanishing";

/**
 * A decision list on a real (memory) router whose page read and decide
 * POST (`/decisions`, or the staff `/org/decisions`) are held at gates, so a test fixes the ORDER in which a read and an
 * answer land. The host is the production shape in small: the loader's list
 * through `useVanishingEntries`, keyed by the caller's key, with the page's
 * own `revalidate()` exposed the way the 15-second re-read calls it.
 *
 * The POST answers a FRESH object each time — single fetch decodes a new one
 * per response, and a card tells this answer from the last by identity.
 *
 * With `refresh`, the host carries the real 15-second re-read
 * (`useVisibleRefresh`) and the route the hosts' own predicate
 * (`shouldRevalidateIgnoringSelection`), so a test can fix the order in
 * which the poll's read, an answer and the answer's re-read land — and see
 * which read the router aborted (`reads`).
 *
 * With `keep`, the route is a page kept through a failed timed re-read,
 * wired the way a route module is: the loader runs the gated read through
 * `keepThroughTimedReread` (the module's `clientLoader`) under the route's
 * own id, and the route has a boundary to fall into. A waiting read can then
 * be made to fail ({@link GatedDecisionList.failRead}).
 */
export interface GatedDecisionList<T> {
  /** POST bodies received so far, in order. */
  readonly posts: Record<string, unknown>[];
  /** The request signal of every read the loader ran, in order — `aborted` says the router dropped it. */
  readonly reads: AbortSignal[];
  /** How many reads and POSTs are waiting at their gates. */
  countHeldReads(): number;
  countHeldPosts(): number;
  /** From now on a read waits at its gate until {@link releaseRead}. */
  holdReads(): void;
  /** From now on a POST waits at its gate until {@link releasePost}. */
  holdPosts(): void;
  /** Start the page's re-read — the 15-second poll's own call. */
  revalidate(): Promise<void>;
  /** Let the OLDEST waiting read return `entries`. */
  releaseRead(entries: readonly T[]): Promise<void>;
  /** Let the NEWEST waiting read return `entries`. */
  releaseNewestRead(entries: readonly T[]): Promise<void>;
  /** Let the OLDEST waiting read fail the way a cut-off fetch does. */
  failRead(): Promise<void>;
  /** Let the NEWEST waiting read fail the way a cut-off fetch does. */
  failNewestRead(): Promise<void>;
  /** {@link failRead} without letting React draw — for a caller that holds its own `act` scope open. */
  failReadUndrawn(): void;
  /**
   * Let the NEWEST waiting read return `entries` and, once the router has
   * taken it in but before React draws it, let the OLDEST fail.
   */
  landNewestThenFailOldest(entries: readonly T[]): Promise<void>;
  /** Let the OLDEST waiting POST return a fresh copy of `answer`. */
  releasePost(answer: Record<string, unknown>): Promise<void>;
  /** What an un-held read returns, and an un-held POST answers. */
  setEntries(entries: readonly T[]): void;
  setAnswer(answer: Record<string, unknown>): void;
  /** Render the host again without a read (a stand-in fetcher shows its next face). */
  redraw(): Promise<void>;
  /** Move to another route — the way a link or the panel's auto-advance leaves the list. */
  leave(): Promise<void>;
  /** Start a move to `to` and return while its read may still be waiting at the gate. */
  startMove(to: string): Promise<void>;
  /** Let the router and React drain. */
  flush(): Promise<void>;
  /** The caller's `afterEach` unmounts these. */
  readonly root: Root;
  readonly container: HTMLElement;
}

export function mountGatedDecisionList<T>(options: {
  entries: readonly T[];
  keyOf: (entry: T) => string;
  /** Draw one entry; `leaving` is the fade fold's face for it (a host with no fold of its own closes its hands on it). */
  renderCard: (entry: T, leaving: boolean) => ReactNode;
  /** The list's own path, where its cards POST: the candidate's `/decisions` (default) or the staff `/org/decisions`. */
  path?: "/decisions" | "/org/decisions";
  /**
   * Mount the real 15-second re-read on the host, and the hosts' revalidation
   * predicate on the route. `"while-entries"` polls only while the list holds
   * an entry, the way the pages poll only while a match card stands.
   */
  refresh?: boolean | "while-entries";
  /** Rendered beside the list, once — a resident part such as the undo sender. */
  beside?: ReactNode;
  /** Make the route a page kept through a failed timed re-read, with a boundary (`data-testid="boundary"`). */
  keep?: boolean;
}): GatedDecisionList<T> {
  const path = options.path ?? "/decisions";
  let entries = options.entries;
  let answer: Record<string, unknown> = { ok: true };
  let readsHeld = false;
  let postsHeld = false;
  type Read = { entries: readonly T[] };
  const readGates: { land: (entries: readonly T[]) => void; fail: () => void }[] = [];
  const ROUTE_ID = "list";
  const postGates: ((answer: Record<string, unknown>) => void)[] = [];
  const posts: Record<string, unknown>[] = [];
  const reads: AbortSignal[] = [];
  let revalidate: (() => Promise<void>) | null = null;
  let redraw: (() => void) | null = null;

  function Host() {
    const data = useLoaderData() as Read;
    const shown = useVanishingEntries(data.entries, options.keyOf);
    const revalidator = useRevalidator();
    useVisibleRefresh(
      options.refresh === true || (options.refresh === "while-entries" && data.entries.length > 0),
    );
    const [, setDrawn] = useState(0);
    redraw = () => setDrawn((count) => count + 1);
    revalidate = () => revalidator.revalidate();
    return (
      <>
        <ul>
          {shown.map(({ entry, leaving }) => (
            <li key={options.keyOf(entry)} data-leaving={leaving ? "true" : undefined}>
              {options.renderCard(entry, leaving)}
            </li>
          ))}
        </ul>
        {options.beside}
      </>
    );
  }

  const router = createMemoryRouter(
    [
      {
        id: ROUTE_ID,
        path,
        element: <Host />,
        ...(options.refresh !== undefined &&
          options.refresh !== false && { shouldRevalidate: shouldRevalidateIgnoringSelection }),
        ...(options.keep === true && { errorElement: <p data-testid="boundary" /> }),
        loader: ({ request }: { request: Request }) => {
          reads.push(request.signal);
          const read = async (): Promise<Read> =>
            readsHeld
              ? new Promise<Read>((resolve, reject) => {
                  readGates.push({
                    land: (next) => resolve({ entries: next }),
                    fail: () => reject(new TypeError("Failed to fetch")),
                  });
                })
              : { entries };
          return options.keep === true ? keepThroughTimedReread([ROUTE_ID], request, read) : read();
        },
        action: async ({ request }: { request: Request }) => {
          posts.push(Object.fromEntries((await request.formData()).entries()));
          return postsHeld
            ? new Promise<Record<string, unknown>>((resolve) => {
                postGates.push((next) => resolve({ ...next }));
              })
            : { ...answer };
        },
      },
      { path: "/elsewhere", element: <p data-testid="elsewhere" /> },
    ],
    { initialEntries: [path] },
  );

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });

  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  return {
    posts,
    reads,
    countHeldReads: () => readGates.length,
    countHeldPosts: () => postGates.length,
    holdReads: () => {
      readsHeld = true;
    },
    holdPosts: () => {
      postsHeld = true;
    },
    revalidate: async () => {
      if (revalidate === null) throw new Error("host not mounted");
      const start = revalidate;
      act(() => {
        void start();
      });
      await flush();
    },
    releaseRead: async (next) => {
      const gate = readGates.shift();
      if (gate === undefined) throw new Error("no read is waiting at the gate");
      gate.land(next);
      await flush();
    },
    releaseNewestRead: async (next) => {
      const gate = readGates.pop();
      if (gate === undefined) throw new Error("no read is waiting at the gate");
      gate.land(next);
      await flush();
    },
    failRead: async () => {
      const gate = readGates.shift();
      if (gate === undefined) throw new Error("no read is waiting at the gate");
      gate.fail();
      await flush();
    },
    landNewestThenFailOldest: async (next) => {
      const newest = readGates.pop();
      const oldest = readGates.shift();
      if (newest === undefined || oldest === undefined) {
        throw new Error("two reads must be waiting at the gate");
      }
      // One act scope: React draws nothing until it closes, while the router settles on real timers inside it.
      await act(async () => {
        newest.land(next);
        await new Promise((resolve) => setTimeout(resolve, 0));
        oldest.fail();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await flush();
    },
    failReadUndrawn: () => {
      const gate = readGates.shift();
      if (gate === undefined) throw new Error("no read is waiting at the gate");
      gate.fail();
    },
    failNewestRead: async () => {
      const gate = readGates.pop();
      if (gate === undefined) throw new Error("no read is waiting at the gate");
      gate.fail();
      await flush();
    },
    releasePost: async (next) => {
      const gate = postGates.shift();
      if (gate === undefined) throw new Error("no POST is waiting at the gate");
      gate(next);
      await flush();
    },
    setEntries: (next) => {
      entries = next;
    },
    setAnswer: (next) => {
      answer = next;
    },
    redraw: async () => {
      const draw = redraw;
      if (draw === null) throw new Error("host not mounted");
      await act(async () => draw());
    },
    leave: async () => {
      await act(async () => {
        await router.navigate("/elsewhere");
      });
      await flush();
    },
    startMove: async (to) => {
      act(() => {
        void router.navigate(to);
      });
      await flush();
    },
    flush,
    root,
    container,
  };
}
