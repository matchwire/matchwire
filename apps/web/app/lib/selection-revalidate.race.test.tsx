// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ShouldRevalidateFunction } from "react-router";
import {
  createMemoryRouter,
  data,
  RouterProvider,
  useFetcher,
  useLoaderData,
  useLocation,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { shouldRevalidate as decisionDetailShouldRevalidate } from "../routes/decision-detail";
import { shouldRevalidate as jobReferenceShouldRevalidate } from "../routes/job-reference";
import {
  armDecisionAckRevalidation,
  disarmDecisionAckRevalidation,
  shouldRevalidateIgnoringSelection,
  shouldRevalidateResidentRead,
} from "./selection-revalidate";

// The selection change can race with the reload that follows a decision.

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PANEL_URL = "/list?panel=22222222-2222-4222-8222-222222222222";
const WALK_URL = "/list?panel=33333333-3333-4333-8333-333333333333";

interface Consult {
  formMethod: string | undefined;
  from: string;
  to: string;
  defaultShouldRevalidate: boolean;
  returned: boolean;
}

let serverVersion: number;
let loaderStartCount: number;
let holdLoader: boolean;
let heldReleases: (() => void)[];
let consults: Consult[];
let loaderSignals: AbortSignal[];
let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

const spyingShouldRevalidate: ShouldRevalidateFunction = (args) => {
  const returned = shouldRevalidateIgnoringSelection(args);
  consults.push({
    formMethod: args.formMethod,
    from: args.currentUrl.pathname + args.currentUrl.search,
    to: args.nextUrl.pathname + args.nextUrl.search,
    defaultShouldRevalidate: args.defaultShouldRevalidate,
    returned,
  });
  return returned;
};

async function listLoader({ request }: { request: Request }): Promise<{ version: number }> {
  loaderStartCount += 1;
  loaderSignals.push(request.signal);
  if (holdLoader) await new Promise<void>((resolve) => heldReleases.push(resolve));
  return { version: serverVersion };
}

function DecideCard() {
  // The decision fetcher posts to `/decisions`, as the real cards do
  // (decision-card.tsx / employer-decision-card.tsx).
  const fetcher = useFetcher<{ ok: boolean }>();
  return (
    <button
      type="button"
      data-testid="decide"
      onClick={() =>
        fetcher.submit({ _action: "decide" }, { method: "post", action: "/decisions" })
      }
    >
      decide
    </button>
  );
}

/**
 * The panel-reader ingredient: ONE resident keyed fetcher that completed a
 * `fetcher.load`, exactly what `ListDetailPanel` keeps mounted for the
 * current/±1 targets. Its presence forces the interrupting navigation off
 * the short-circuit branch — the condition under which the swallow exists.
 */
function PanelReader() {
  const fetcher = useFetcher<{ n: number }>({ key: "panel-reader" });
  return (
    <button type="button" data-testid="panel-load" onClick={() => fetcher.load("/panel-data")}>
      {String(fetcher.data?.n ?? "-")}
    </button>
  );
}

/**
 * `fetcherOwner: "card"` mirrors the real surface: the decision card owns the
 * fetcher and unmounts when the selection-only navigation advances the panel —
 * the harness card renders only while no `panel` param is present, so the
 * interrupting navigation itself unmounts it mid-revalidation.
 */
let fetcherOwner: "route" | "card";

function ListScreen() {
  const { version } = useLoaderData() as { version: number };
  const location = useLocation();
  const panelOpen = new URLSearchParams(location.search).has("panel");
  return (
    <div>
      <output data-testid="version">{String(version)}</output>
      {fetcherOwner === "route" || !panelOpen ? <DecideCard /> : null}
      <PanelReader />
    </div>
  );
}

async function mount(): Promise<void> {
  serverVersion = 0;
  loaderStartCount = 0;
  holdLoader = false;
  heldReleases = [];
  consults = [];
  loaderSignals = [];
  router = createMemoryRouter(
    [
      {
        path: "/list",
        loader: listLoader,
        shouldRevalidate: spyingShouldRevalidate,
        element: <ListScreen />,
      },
      {
        path: "/panel-data",
        loader: async () => ({ n: 1 }),
      },
      {
        path: "/decisions",
        action: async () => {
          serverVersion += 1;
          return { ok: true };
        },
      },
    ],
    { initialEntries: ["/list"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
  // Warm the panel-reader ingredient (a completed resident fetcher.load).
  await act(async () => {
    container.querySelector<HTMLButtonElement>("[data-testid='panel-load']")?.click();
  });
  await settleReleasingHeld();
  consults.length = 0;
}

afterEach(() => {
  disarmDecisionAckRevalidation();
  act(() => {
    root.unmount();
  });
  container.remove();
});

const shownVersion = (): string | null | undefined =>
  container.querySelector("[data-testid='version']")?.textContent;

function routerIdle(): boolean {
  return (
    router.state.navigation.state === "idle" &&
    router.state.revalidation === "idle" &&
    [...router.state.fetchers.values()].every((fetcher) => fetcher.state === "idle")
  );
}

/** Drive microtasks until fully idle, releasing any loader still held. */
async function settleReleasingHeld(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    if (routerIdle() && heldReleases.length === 0) return;
    await act(async () => {
      for (const release of heldReleases.splice(0)) release();
    });
  }
  throw new Error("router did not settle");
}

type Interruption = "after-navigation" | "with-navigation" | "advance-then-close";

/**
 * The race: fetcher POST resolves → its revalidation loader is held in
 * flight → a selection-only `replace` navigation interrupts → everything is
 * released. `release` picks the deterministic scheduling of the release
 * relative to the interrupting navigation(s).
 */
async function driveRace(release: Interruption, owner: "route" | "card"): Promise<void> {
  fetcherOwner = owner;
  await mount();
  expect(shownVersion()).toBe("0");
  holdLoader = true;
  await act(async () => {
    container.querySelector<HTMLButtonElement>("[data-testid='decide']")?.click();
  });
  // The action resolved and its revalidation loader is now held in flight.
  expect(heldReleases.length).toBe(1);
  expect(serverVersion).toBe(1);
  if (release === "with-navigation") {
    // The release lands in the same microtask batch as the navigation.
    await act(async () => {
      void router.navigate(PANEL_URL, { replace: true });
      for (const releaseHeld of heldReleases.splice(0)) releaseHeld();
    });
  } else if (release === "advance-then-close") {
    // Auto-advance then close (both selection-only) before the release.
    await act(async () => {
      void router.navigate(PANEL_URL, { replace: true });
    });
    await act(async () => {
      void router.navigate("/list", { replace: true });
    });
  } else {
    await act(async () => {
      void router.navigate(PANEL_URL, { replace: true });
    });
  }
  holdLoader = false;
  await settleReleasingHeld();
}

/**
 * The kernel's post-ack refresh (`list-detail-panel.tsx`): once the ack's
 * navigation landed and the router is idle, arm → `revalidate()` → disarm
 * on settle. Asserts the refresh is scrim-safe: the navigation state never
 * leaves idle while the revalidation runs.
 */
async function ackRefresh(): Promise<void> {
  armDecisionAckRevalidation("ack");
  let sawNavigationMove = false;
  const unsubscribe = router.subscribe((state) => {
    if (state.navigation.state !== "idle") sawNavigationMove = true;
  });
  await act(async () => {
    void router.revalidate();
  });
  await settleReleasingHeld();
  unsubscribe();
  disarmDecisionAckRevalidation();
  expect(sawNavigationMove).toBe(false);
}

describe("R1: acknowledgment refresh resolves interrupted persistent fetcher.load races in RR 8.3", () => {
  it("demonstrates that interrupting navigation cancels action revalidation and prevents UI updates", async () => {
    await driveRace("after-navigation", "card");
    // The swallow: the in-flight revalidation was ABORTED and the vetoed
    // interrupting pass ran no replacement loader — the list stays stale.
    // If a router upgrade makes this assertion fail (version reaches "1"),
    // the kernel's post-ack refresh can retire.
    expect(shownVersion()).toBe("0");
    expect(routerIdle()).toBe(true);
    expect(loaderSignals.some((signal) => signal.aborted)).toBe(true);
    // The interrupting pass consults WITHOUT the submission context and the
    // selection veto swallows it — the mechanism under pin.
    const interrupting = consults.at(-1);
    expect(interrupting).toMatchObject({
      formMethod: undefined,
      to: PANEL_URL,
      returned: false,
    });
  });

  it.each([
    ["after-navigation", "route"],
    ["with-navigation", "route"],
    ["after-navigation", "card"],
    ["with-navigation", "card"],
    ["advance-then-close", "card"],
  ] as const satisfies readonly (readonly [Interruption, "route" | "card"])[])(
    "updates the UI while navigation stays idle after acknowledgment for release %s and fetcher owner %s",
    async (release, owner) => {
      await driveRace(release, owner);
      await ackRefresh();
      // AC: the armed identical-URL revalidation re-runs the loader without
      // moving the navigation state (zero scrim fuel) and the post-decision
      // data lands.
      expect(shownVersion()).toBe("1");
      expect(routerIdle()).toBe(true);
    },
  );

  it("checks refresh context with no formMethod, identical URL and true default and result", async () => {
    await driveRace("after-navigation", "card");
    const before = consults.length;
    await ackRefresh();
    const refreshConsults = consults.slice(before);
    expect(refreshConsults.length).toBeGreaterThan(0);
    for (const consult of refreshConsults) {
      expect(consult).toMatchObject({
        formMethod: undefined,
        from: PANEL_URL,
        to: PANEL_URL,
        defaultShouldRevalidate: true,
        returned: true,
      });
    }
  });

  it("runs no loaders and records no new exposure after disarming", async () => {
    await driveRace("after-navigation", "card");
    await ackRefresh();
    const startsAfterRefresh = loaderStartCount;
    await act(async () => {
      void router.navigate(WALK_URL, { replace: true });
    });
    await settleReleasingHeld();
    expect(loaderStartCount).toBe(startsAfterRefresh);
    expect(consults.at(-1)).toMatchObject({ to: WALK_URL, returned: false });
  });
});

/**
 * The resident reads and the ack's navigation — the scrim's fuel. A
 * navigation waits for every fetcher it re-reads, so "the decision ack's
 * selection move carries no read" has to hold for the panel's RESIDENT read
 * fetchers too: a read slower than the scrim's 150ms grace would otherwise
 * show the full-screen scrim on every in-panel decision. This harness runs
 * the router's full loader path (a dataStrategy is installed, as framework
 * mode does) with the REAL predicates of two resident-read routes — the
 * decision detail and the job reference — next to a predicate-less control,
 * and holds every read open so "the navigation waited" is a state, not a
 * duration.
 *
 * A read still in flight at the decision takes a road no predicate guards:
 * the write cancels it and re-reads it unasked, and a navigation started
 * before that re-read returns re-reads it unasked again (the router keeps no
 * settled data for an idle fetcher, so it reads the revalidating one as
 * mid-initial-load). The three shapes below pin that road as REASON and its
 * CONTRACT in one pair each — the same navigation, started once the write
 * has settled, runs no read and lands idle. The panel kernel holds the
 * ack's move on exactly that instant (`list-detail-panel.tsx`); should a
 * router upgrade turn a reason half green, the hold can retire.
 */
describe("waits for pending persistent reads before decision acknowledgment navigation in RR 8.3", () => {
  const HOST = "/list?panel=advance:a";
  const ADVANCED = "/list?panel=advance:b";
  type ReaderName = "detail" | "neighbor" | "reference" | "window" | "bare";
  const READER_PATHS: Record<ReaderName, string> = {
    detail: "/decisions/advance/a",
    neighbor: "/decisions/advance/b",
    reference: "/jobs/j/reference",
    window: "/messages/t/window",
    bare: "/bare",
  };

  let starts: Record<ReaderName | "list", number>;
  let hold: boolean;
  let held: (() => void)[];
  let residentRouter: ReturnType<typeof createMemoryRouter>;
  let residentRoot: Root;
  let residentContainer: HTMLElement;
  let mounted = false;

  const gated = (name: ReaderName | "list") => async () => {
    starts[name] += 1;
    if (hold) await new Promise<void>((resolve) => held.push(resolve));
    return { name, at: starts[name] };
  };

  function Screen({ readers }: { readers: readonly ReaderName[] }) {
    const decide = useFetcher<{ ok: boolean }>();
    useLocation();
    return (
      <div>
        <button
          type="button"
          data-testid="resident-decide"
          onClick={() =>
            decide.submit({ _action: "decide" }, { method: "post", action: "/decisions" })
          }
        >
          decide
        </button>
        {readers.map((name) => (
          <Reader key={name} name={name} />
        ))}
      </div>
    );
  }

  function Reader({ name }: { name: ReaderName }) {
    const fetcher = useFetcher<{ at: number }>({ key: `resident:${name}` });
    return (
      <button
        type="button"
        data-testid={`resident-load-${name}`}
        onClick={() => fetcher.load(READER_PATHS[name])}
      >
        {String(fetcher.data?.at ?? "-")}
      </button>
    );
  }

  async function click(testId: string): Promise<void> {
    await act(async () => {
      residentContainer.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`)?.click();
    });
  }

  async function release(): Promise<void> {
    for (let i = 0; i < 30; i += 1) {
      const idle =
        residentRouter.state.navigation.state === "idle" &&
        residentRouter.state.revalidation === "idle" &&
        [...residentRouter.state.fetchers.values()].every((fetcher) => fetcher.state === "idle");
      if (idle && held.length === 0) return;
      await act(async () => {
        for (const resolve of held.splice(0)) resolve();
      });
    }
    throw new Error("router did not settle");
  }

  /** Mount on the open panel's URL with `readers` resident; `warm` ones hold settled data. */
  async function mountResident(
    readers: readonly ReaderName[],
    warm: readonly ReaderName[],
  ): Promise<void> {
    starts = { list: 0, detail: 0, neighbor: 0, reference: 0, window: 0, bare: 0 };
    hold = false;
    held = [];
    residentRouter = createMemoryRouter(
      [
        {
          path: "/list",
          loader: gated("list"),
          shouldRevalidate: shouldRevalidateIgnoringSelection,
          element: <Screen readers={readers} />,
        },
        {
          path: "/decisions/:kind/:ref",
          loader: ({ params }) => gated(params.ref === "a" ? "detail" : "neighbor")(),
          shouldRevalidate: decisionDetailShouldRevalidate,
        },
        {
          path: "/jobs/:jobId/reference",
          loader: gated("reference"),
          shouldRevalidate: jobReferenceShouldRevalidate,
        },
        {
          // A window a decision CAN change (the chat window's predicate).
          path: "/messages/:threadId/window",
          loader: gated("window"),
          shouldRevalidate: shouldRevalidateResidentRead,
        },
        { path: "/bare", loader: gated("bare") },
        { path: "/decisions", action: async () => ({ ok: true }) },
      ],
      {
        initialEntries: [HOST],
        // Framework mode installs a dataStrategy, which takes every
        // navigation off the router's no-loader short-circuit.
        dataStrategy: async ({ matches }) => {
          const loading = matches.filter((match) => match.shouldLoad);
          const entries = await Promise.all(
            loading.map(async (match) => [match.route.id, await match.resolve()] as const),
          );
          return Object.fromEntries(entries);
        },
      },
    );
    residentContainer = document.createElement("div");
    document.body.appendChild(residentContainer);
    residentRoot = createRoot(residentContainer);
    mounted = true;
    await act(async () => {
      residentRoot.render(<RouterProvider router={residentRouter} />);
    });
    for (const name of warm) await click(`resident-load-${name}`);
    await release();
    starts = { list: 0, detail: 0, neighbor: 0, reference: 0, window: 0, bare: 0 };
  }

  /** Decide with every read held open, then the ack's auto-advance — nothing released yet. */
  async function decideThenAdvance(): Promise<void> {
    hold = true;
    await click("resident-decide");
    await act(async () => {
      void residentRouter.navigate(ADVANCED, { replace: true });
    });
  }

  afterEach(() => {
    if (!mounted) return;
    mounted = false;
    act(() => {
      residentRoot.unmount();
    });
    residentContainer.remove();
  });

  it("completes panel replacement during decision revalidation without releasing requests or calling persistent loaders", async () => {
    await mountResident(["detail", "neighbor", "reference"], ["detail", "neighbor", "reference"]);
    await decideThenAdvance();
    // Every read is still held — and the navigation has landed regardless.
    expect(residentRouter.state.navigation.state).toBe("idle");
    expect(residentRouter.state.location.search).toBe("?panel=advance:b");
    expect({ ...starts, list: 0 }).toEqual({
      list: 0,
      detail: 0,
      neighbor: 0,
      reference: 0,
      window: 0,
      bare: 0,
    });
    hold = false;
    await release();
  });

  it("demonstrates navigation inheriting decision revalidation without consulting routes lacking a predicate", async () => {
    // The road `shouldRevalidateResidentRead` closes by sitting out the
    // in-panel decision write: if a router upgrade makes this navigation land
    // without releasing the read, that half of the predicate can retire.
    await mountResident(["bare"], ["bare"]);
    await decideThenAdvance();
    expect(residentRouter.state.navigation.state).toBe("loading");
    expect(starts.bare).toBe(2);
    hold = false;
    await release();
    expect(residentRouter.state.navigation.state).toBe("idle");
  });

  it("refreshes persistent reads on one armed pass while navigation stays idle", async () => {
    await mountResident(["detail", "neighbor", "reference"], ["detail", "neighbor", "reference"]);
    await decideThenAdvance();
    hold = false;
    await release();
    const before = { ...starts };
    let sawNavigationMove = false;
    const unsubscribe = residentRouter.subscribe((state) => {
      if (state.navigation.state !== "idle") sawNavigationMove = true;
    });
    armDecisionAckRevalidation("ack");
    await act(async () => {
      void residentRouter.revalidate();
    });
    await release();
    disarmDecisionAckRevalidation();
    unsubscribe();
    expect(sawNavigationMove).toBe(false);
    expect(starts.detail - before.detail).toBe(1);
    expect(starts.neighbor - before.neighbor).toBe(1);
    expect(starts.reference - before.reference).toBe(1);
  });

  it("keeps decision details open on unarmed same-URL revalidation", async () => {
    await mountResident(["detail", "neighbor"], ["detail", "neighbor"]);
    await act(async () => {
      void residentRouter.revalidate();
    });
    await release();
    expect(starts.detail).toBe(0);
    expect(starts.neighbor).toBe(0);
  });

  /** The ack's navigation once the write has settled: nothing left to carry. */
  async function settleThenAdvance(): Promise<Record<ReaderName | "list", number>> {
    hold = false;
    await release();
    const settled = { ...starts };
    await act(async () => {
      void residentRouter.navigate(ADVANCED, { replace: true });
    });
    return settled;
  }

  it("case 3: avoids inheriting affected panel reads by navigating after submission settles", async () => {
    // The chat window re-reads on the decision write (a reply changes it, and
    // no armed pass follows a reply sent from the stacked chat), so a window
    // left resident is in flight at the ack.
    await mountResident(["detail", "window"], ["detail", "window"]);
    await decideThenAdvance();
    expect(residentRouter.state.navigation.state).toBe("loading");
    expect(starts.detail).toBe(0);
    expect(starts.window).toBe(2);
    hold = false;
    await release();
    expect(residentRouter.state.navigation.state).toBe("idle");

    // The contract the kernel's hold relies on.
    await mountResident(["detail", "window"], ["detail", "window"]);
    hold = true;
    await click("resident-decide");
    const settled = await settleThenAdvance();
    expect(residentRouter.state.navigation.state).toBe("idle");
    expect(residentRouter.state.location.search).toBe("?panel=advance:b");
    expect(starts).toEqual(settled);
  });

  it("case 2: avoids inheriting prior decision refreshes by navigating after submission settles", async () => {
    await mountResident(["detail", "neighbor", "reference"], ["detail", "neighbor", "reference"]);
    // The previous decision's armed refresh is re-reading the residents…
    hold = true;
    armDecisionAckRevalidation("ack");
    await act(async () => {
      void residentRouter.revalidate();
    });
    const refreshing = { ...starts };
    expect(refreshing.detail).toBe(1);
    // …when the next decision is made and its ack advances at once.
    await click("resident-decide");
    await act(async () => {
      void residentRouter.navigate(ADVANCED, { replace: true });
    });
    expect(residentRouter.state.navigation.state).toBe("loading");
    expect(starts.detail).toBeGreaterThan(refreshing.detail);
    hold = false;
    await release();
    disarmDecisionAckRevalidation();
    expect(residentRouter.state.navigation.state).toBe("idle");

    // The contract: the same decision, its ack held until the write settled.
    await mountResident(["detail", "neighbor", "reference"], ["detail", "neighbor", "reference"]);
    hold = true;
    armDecisionAckRevalidation("ack");
    await act(async () => {
      void residentRouter.revalidate();
    });
    await click("resident-decide");
    hold = false;
    await release();
    disarmDecisionAckRevalidation();
    const settled = { ...starts };
    await act(async () => {
      void residentRouter.navigate(ADVANCED, { replace: true });
    });
    expect(residentRouter.state.navigation.state).toBe("idle");
    expect(residentRouter.state.location.search).toBe("?panel=advance:b");
    expect(starts).toEqual(settled);
  });

  it("case 1: avoids inheriting pending prefetches by navigating after submission settles", async () => {
    // The neighbor's first read is still in flight at the decide. The
    // submission cancels it and the router re-reads it, unasked, with the
    // write's revalidation and again with the ack's navigation — no predicate
    // is consulted on either hop, so nothing in this repository can veto it.
    await mountResident(["detail", "neighbor", "reference"], ["detail", "reference"]);
    hold = true;
    await click("resident-load-neighbor");
    await click("resident-decide");
    await act(async () => {
      void residentRouter.navigate(ADVANCED, { replace: true });
    });
    expect(residentRouter.state.navigation.state).toBe("loading");
    expect(starts.detail).toBe(0);
    expect(starts.reference).toBe(0);
    expect(starts.neighbor).toBeGreaterThanOrEqual(2);
    hold = false;
    await release();
    expect(residentRouter.state.navigation.state).toBe("idle");

    // The contract: the prefetch returned with the write; the move reads nothing.
    await mountResident(["detail", "neighbor", "reference"], ["detail", "reference"]);
    hold = true;
    await click("resident-load-neighbor");
    await click("resident-decide");
    const settled = await settleThenAdvance();
    expect(residentRouter.state.navigation.state).toBe("idle");
    expect(residentRouter.state.location.search).toBe("?panel=advance:b");
    expect(starts).toEqual(settled);
  });

  it("recovers a loading read on revalidate() after a second navigation cancels the first following write revalidation (RR 8.5.1)", async () => {
    // The watch for a router upgrade: if the second move picks the read up
    // again, or the read settles on its own, this goes red and the debt the
    // kernel takes for a replaced move (`reread-debt.ts`) can retire.
    const windowRead = () => residentRouter.state.fetchers.get("resident:window")?.state;
    await mountResident(["window"], ["window"]);
    hold = true;
    await click("resident-decide");
    // The write was answered: its pass re-reads the list and the window.
    expect(starts).toMatchObject({ list: 1, window: 1 });
    await act(async () => {
      void residentRouter.navigate(ADVANCED, { replace: true });
    });
    // The first move took the window's read with it and waits on it.
    expect(residentRouter.state.navigation.state).toBe("loading");
    expect(starts.window).toBe(2);
    // The write's own pass settles (its two reads return); the move's read stays out.
    await act(async () => {
      for (const resolve of held.splice(0, 2)) resolve();
    });
    expect(held).toHaveLength(1);
    expect(residentRouter.state.navigation.state).toBe("loading");
    // The second move lands at once and leaves the read behind.
    await act(async () => {
      void residentRouter.navigate("/list?panel=advance:c", { replace: true });
    });
    expect(residentRouter.state.navigation.state).toBe("idle");
    expect(residentRouter.state.location.search).toBe("?panel=advance:c");
    expect(starts.window).toBe(2);
    hold = false;
    await act(async () => {
      for (const resolve of held.splice(0)) resolve();
    });
    await act(async () => {});
    expect(windowRead()).toBe("loading");

    await act(async () => {
      void residentRouter.revalidate();
    });
    await release();
    // Read again and settled (the router keeps no entry for a settled read).
    expect(windowRead()).toBeUndefined();
    expect(starts.window).toBe(3);
  });
});

/**
 * The router's default for a FETCHER's consult after a write is its
 * revalidation-required flag alone: the "identical current and next URL"
 * clause that keeps a ROUTE loader re-reading does not exist for fetchers.
 * A submission raises the flag and a navigation that lands lowers it
 * (`completeNavigation`). Through react-router 8.3.1 that was the whole
 * story, so a hand pressed in the panel, followed by a walk that landed
 * before the answer, consulted every resident read with
 * `defaultShouldRevalidate: false` (zero re-reads) while the host list was
 * consulted with `true`. From 8.5.1 the router raises the flag again when the
 * answer returns (`handleFetcherAction`, remix-run/react-router pull 15686), so
 * the same consult now arrives with `true`. `shouldRevalidateResidentRead`
 * answers the submission itself either way (D-241): the rule is the
 * product's, and the router's default is only pinned here so a release that
 * moves it again turns this file red. Pinned on the real router with the
 * full loader path (a dataStrategy, as framework mode installs); the control
 * is the arm before D-241 (the selection move vetoed, the submission handed
 * to the default) and shows the default, the shipped predicate the re-read.
 */
describe("defaults both persistent fetcher and route to true after navigation precedes the write response (RR 8.5.1)", () => {
  const HOST = "/list?panel=a";
  const WALKED = "/list?panel=b";
  interface WriteConsult {
    route: "list" | "room";
    formMethod: string | undefined;
    defaultShouldRevalidate: boolean;
    actionStatus: number | undefined;
    returned: boolean;
  }
  let writeConsults: WriteConsult[];
  let roomStarts: number;
  let listStarts: number;
  let releaseWrite: (() => void) | null;
  let writeStatus: number;
  let walkRouter: ReturnType<typeof createMemoryRouter>;
  let walkRoot: Root;
  let walkContainer: HTMLElement;
  let walkMounted = false;

  /** The arm before D-241: the selection move vetoed, the submission handed to the router default. */
  const defaultOnWrite: ShouldRevalidateFunction = (args) =>
    args.formMethod !== undefined
      ? args.defaultShouldRevalidate
      : shouldRevalidateResidentRead(args);

  function spying(route: "list" | "room", predicate: ShouldRevalidateFunction) {
    const spy: ShouldRevalidateFunction = (args) => {
      const returned = predicate(args);
      if (args.formMethod !== undefined) {
        writeConsults.push({
          route,
          formMethod: args.formMethod,
          defaultShouldRevalidate: args.defaultShouldRevalidate,
          actionStatus: args.actionStatus,
          returned,
        });
      }
      return returned;
    };
    return spy;
  }

  function WalkScreen() {
    const hand = useFetcher<{ ok: boolean }>();
    const room = useFetcher<{ at: number }>({ key: "room:a" });
    useLocation();
    return (
      <div>
        <button type="button" data-testid="walk-room-load" onClick={() => room.load("/room/a")}>
          {String(room.data?.at ?? "-")}
        </button>
        <button
          type="button"
          data-testid="walk-hand"
          onClick={() => hand.submit({ _action: "star" }, { method: "post", action: "/room/a" })}
        >
          hand
        </button>
      </div>
    );
  }

  async function walkSettle(): Promise<void> {
    for (let i = 0; i < 30; i += 1) {
      const idle =
        walkRouter.state.navigation.state === "idle" &&
        walkRouter.state.revalidation === "idle" &&
        [...walkRouter.state.fetchers.values()].every((fetcher) => fetcher.state === "idle");
      if (idle) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    throw new Error("router did not settle");
  }

  /** Mount on the open panel with the room's read resident and warm. */
  async function mountWalk(roomPredicate: ShouldRevalidateFunction): Promise<void> {
    writeConsults = [];
    roomStarts = 0;
    listStarts = 0;
    releaseWrite = null;
    writeStatus = 200;
    walkRouter = createMemoryRouter(
      [
        {
          path: "/list",
          loader: async () => {
            listStarts += 1;
            return { ok: true };
          },
          shouldRevalidate: spying("list", shouldRevalidateIgnoringSelection),
          element: <WalkScreen />,
        },
        {
          path: "/room/:id",
          loader: async () => {
            roomStarts += 1;
            return { at: roomStarts };
          },
          action: async () => {
            await new Promise<void>((resolve) => {
              releaseWrite = resolve;
            });
            return data({ ok: writeStatus < 400 }, { status: writeStatus });
          },
          shouldRevalidate: spying("room", roomPredicate),
        },
      ],
      {
        initialEntries: [HOST],
        dataStrategy: async ({ matches }) => {
          const loading = matches.filter((match) => match.shouldLoad);
          const entries = await Promise.all(
            loading.map(async (match) => [match.route.id, await match.resolve()] as const),
          );
          return Object.fromEntries(entries);
        },
      },
    );
    walkContainer = document.createElement("div");
    document.body.appendChild(walkContainer);
    walkRoot = createRoot(walkContainer);
    walkMounted = true;
    await act(async () => {
      walkRoot.render(<RouterProvider router={walkRouter} />);
    });
    await act(async () => {
      walkContainer.querySelector<HTMLButtonElement>("[data-testid='walk-room-load']")?.click();
    });
    await walkSettle();
    roomStarts = 0;
    listStarts = 0;
  }

  /** Press the hand (its action held), optionally walk, then let the answer land. */
  async function handThenAnswer(walk: boolean): Promise<void> {
    await act(async () => {
      walkContainer.querySelector<HTMLButtonElement>("[data-testid='walk-hand']")?.click();
    });
    expect(releaseWrite).not.toBeNull();
    if (walk) {
      await act(async () => {
        void walkRouter.navigate(WALKED, { replace: true });
      });
      // The walk landed with the answer still out: no loader ran for it.
      expect(walkRouter.state.navigation.state).toBe("idle");
      expect(walkRouter.state.location.search).toBe("?panel=b");
      expect(listStarts).toBe(0);
      expect(roomStarts).toBe(0);
    }
    await act(async () => {
      releaseWrite?.();
    });
    await walkSettle();
  }

  afterEach(() => {
    if (!walkMounted) return;
    walkMounted = false;
    act(() => {
      walkRoot.unmount();
    });
    walkContainer.remove();
  });

  it("refreshes both fetcher and host by default after navigation unlike fetchers through 8.3.1", async () => {
    await mountWalk(defaultOnWrite);
    await handThenAnswer(true);
    const room = writeConsults.filter((consult) => consult.route === "room");
    const list = writeConsults.filter((consult) => consult.route === "list");
    expect(room.length).toBeGreaterThan(0);
    for (const consult of room) {
      expect(consult).toMatchObject({
        defaultShouldRevalidate: true,
        actionStatus: 200,
        returned: true,
      });
    }
    expect(list.length).toBeGreaterThan(0);
    for (const consult of list) {
      expect(consult).toMatchObject({ defaultShouldRevalidate: true, returned: true });
    }
    expect(roomStarts).toBe(1);
    expect(listStarts).toBe(1);
  });

  it("refreshes persistent fetchers by default without navigation", async () => {
    await mountWalk(defaultOnWrite);
    await handThenAnswer(false);
    const room = writeConsults.filter((consult) => consult.route === "room");
    expect(room.length).toBeGreaterThan(0);
    for (const consult of room) {
      expect(consult).toMatchObject({ defaultShouldRevalidate: true, returned: true });
    }
    expect(roomStarts).toBe(1);
  });

  it("revalidates through shouldRevalidateResidentRead after navigation (D-241)", async () => {
    await mountWalk(shouldRevalidateResidentRead);
    await handThenAnswer(true);
    const room = writeConsults.filter((consult) => consult.route === "room");
    expect(room.length).toBeGreaterThan(0);
    for (const consult of room) {
      expect(consult).toMatchObject({ defaultShouldRevalidate: true, returned: true });
    }
    expect(roomStarts).toBe(1);
    expect(listStarts).toBe(1);
  });

  it("preserves the default skip on an action returning 400", async () => {
    await mountWalk(shouldRevalidateResidentRead);
    writeStatus = 400;
    await handThenAnswer(true);
    const room = writeConsults.filter((consult) => consult.route === "room");
    expect(room.length).toBeGreaterThan(0);
    for (const consult of room) {
      expect(consult).toMatchObject({
        actionStatus: 400,
        defaultShouldRevalidate: false,
        returned: false,
      });
    }
    expect(roomStarts).toBe(0);
  });
});
