import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { inPageMoveOptions } from "../lib/in-page-move";
import { panelHandMoveState } from "../lib/panel-hand-move";
import { SYMBOL_PADS, SYMBOL_PATH_D, SYMBOL_STROKE_WIDTH } from "./brand-geometry.generated";
import {
  createNavProgressMachine,
  isPendingNavigation,
  isExcludedNavigationInFlight,
  NAV_PROGRESS_DELAY_MS,
  NAV_PROGRESS_FADE_MS,
  NavigationProgress,
  NavigationProgressView,
  shouldShowNavigationProgress,
  type NavProgressPhase,
} from "./navigation-progress";

/**
 * Verifies timing with fake timers and rendering with markup assertions.
 * Router-driven transitions are separated into the framework-free machine and
 * the `isPendingNavigation` state predicate. Browser coverage owns integration
 * with `useNavigation` (ADR-0057).
 */

const componentsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(componentsDir, "..", "..", "..", "..");

describe("createNavProgressMachine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function record(): {
    phases: NavProgressPhase[];
    machine: ReturnType<typeof createNavProgressMachine>;
  } {
    const phases: NavProgressPhase[] = [];
    const machine = createNavProgressMachine((phase) => phases.push(phase));
    return { phases, machine };
  }

  it("becomes visible only after 150ms of activity", () => {
    const { phases, machine } = record();
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS - 1);
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(["visible"]);
  });

  it("stays hidden when idle resumes within 150ms", () => {
    const { phases, machine } = record();
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS - 50);
    machine.setActive(false);
    vi.advanceTimersByTime(10_000);
    expect(phases).toEqual([]);
  });

  it("transitions through leaving to hidden when visible activity ends", () => {
    const { phases, machine } = record();
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS);
    machine.drawn();
    machine.setActive(false);
    expect(phases).toEqual(["visible", "leaving"]);
    vi.advanceTimersByTime(NAV_PROGRESS_FADE_MS);
    expect(phases).toEqual(["visible", "leaving", "hidden"]);
  });

  it("returns straight to hidden when activity ends before the scrim is drawn, and delays the next one in full", () => {
    const { phases, machine } = record();
    // An earlier scrim that was drawn says nothing about this one.
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS);
    machine.drawn();
    machine.setActive(false);
    vi.advanceTimersByTime(NAV_PROGRESS_FADE_MS);
    phases.length = 0;
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS);
    machine.setActive(false);
    expect(phases).toEqual(["visible", "hidden"]);
    // A report that arrives after the end does not count for the next scrim.
    machine.drawn();
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS - 1);
    expect(phases).toEqual(["visible", "hidden"]);
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(["visible", "hidden", "visible"]);
    machine.setActive(false);
    expect(phases).toEqual(["visible", "hidden", "visible", "hidden"]);
  });

  it("interrupts fade-out and resumes visibility immediately on renewed activity", () => {
    const { phases, machine } = record();
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS);
    machine.drawn();
    machine.setActive(false);
    machine.setActive(true);
    expect(phases).toEqual(["visible", "leaving", "visible"]);
    // A cancelled fade timer must not hide the reactivated indicator.
    vi.advanceTimersByTime(10_000);
    expect(phases).toEqual(["visible", "leaving", "visible"]);
  });

  it("keeps the original delay across repeated active notifications from loading to submitting", () => {
    const { phases, machine } = record();
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS - 50);
    machine.setActive(true); // Models a loading-to-submitting state change.
    vi.advanceTimersByTime(50);
    expect(phases).toEqual(["visible"]);
  });

  it("cancels pending timers on disposal for safe unmount", () => {
    const { phases, machine } = record();
    machine.setActive(true);
    machine.dispose();
    vi.advanceTimersByTime(10_000);
    expect(phases).toEqual([]);
  });

  it("still delays display after disposal and reactivation under StrictMode", () => {
    const { phases, machine } = record();
    machine.setActive(true);
    machine.dispose(); // Models effect cleanup during a pending remount.
    machine.setActive(true);
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS);
    expect(phases).toEqual(["visible"]);
  });
});

describe("isPendingNavigation", () => {
  it("stays hidden during idle navigation with only fetcher activity", () => {
    expect(isPendingNavigation("idle")).toBe(false);
  });
});

describe("shouldShowNavigationProgress", () => {
  const url = (path: string) => new URL(path, "https://matchwire.test");

  it.each([
    ["open", "/profile", "/profile?settings=account"],
    ["switch", "/profile?settings=account", "/profile?settings=notifications"],
    ["close", "/profile?settings=notifications", "/profile"],
  ])("suppresses the navigation scrim for settings modal %s", (_name, current, next) => {
    expect(
      shouldShowNavigationProgress({
        state: "loading",
        currentUrl: url(current),
        nextUrl: url(next),
        hasSubmission: false,
      }),
    ).toBe(false);
  });

  it("treats unrelated query changes as ordinary navigation", () => {
    expect(
      shouldShowNavigationProgress({
        state: "loading",
        currentUrl: url("/profile?settings=account&panel=x"),
        nextUrl: url("/profile?settings=notifications&panel=y"),
        hasSubmission: false,
      }),
    ).toBe(true);
  });

  it("keeps the scrim for form submissions to settings URLs", () => {
    expect(
      shouldShowNavigationProgress({
        state: "submitting",
        currentUrl: url("/profile?settings=account"),
        nextUrl: url("/profile?settings=notifications"),
        hasSubmission: true,
      }),
    ).toBe(true);
  });

  it("keeps the scrim for same-URL revalidation and unknown pending destinations", () => {
    const currentUrl = url("/profile?settings=account");
    expect(
      shouldShowNavigationProgress({
        state: "loading",
        currentUrl,
        nextUrl: currentUrl,
        hasSubmission: false,
      }),
    ).toBe(true);
    expect(
      shouldShowNavigationProgress({
        state: "loading",
        currentUrl,
        nextUrl: undefined,
        hasSubmission: false,
      }),
    ).toBe(true);
  });
});

describe("shouldShowNavigationProgress with in-page markers", () => {
  const url = (path: string) => new URL(path, "https://matchwire.test");
  const marked = inPageMoveOptions().state;

  it("skips the overlay for tab navigation marked mwInPageMove: true without submission", () => {
    expect(
      shouldShowNavigationProgress({
        state: "loading",
        currentUrl: url("/org/decisions?tab=advance"),
        nextUrl: url("/org/decisions?tab=log"),
        nextState: marked,
        hasSubmission: false,
      }),
    ).toBe(false);
  });

  it("shows the overlay for marked submissions", () => {
    expect(
      shouldShowNavigationProgress({
        state: "submitting",
        currentUrl: url("/org/decisions?tab=advance"),
        nextUrl: url("/org/decisions?tab=log"),
        nextState: marked,
        hasSubmission: true,
      }),
    ).toBe(true);
  });

  it("skips the overlay for a marked move to the unchanged address, but not for its submission or an unmarked one", () => {
    const unchanged = {
      currentUrl: url("/org/members?role=&q=pro"),
      nextUrl: url("/org/members?role=&q=pro"),
    };
    const loading = { ...unchanged, state: "loading", hasSubmission: false } as const;
    expect(shouldShowNavigationProgress({ ...loading, nextState: marked })).toBe(false);
    expect(shouldShowNavigationProgress({ ...loading, nextState: null })).toBe(true);
    expect(
      shouldShowNavigationProgress({
        ...unchanged,
        state: "submitting",
        nextState: marked,
        hasSubmission: true,
      }),
    ).toBe(true);
  });

  it("shows the overlay for unmarked tab navigation", () => {
    for (const nextState of [
      undefined,
      null,
      {},
      { mwInPageMove: false },
      { mwPanelInvalid: true },
    ]) {
      expect(
        shouldShowNavigationProgress({
          state: "loading",
          currentUrl: url("/jobs?tab=open"),
          nextUrl: url("/jobs?tab=closed"),
          nextState,
          hasSubmission: false,
        }),
      ).toBe(true);
    }
  });

  it("limits the marker to same-path navigation and shows the overlay for cross-route history and unknown destinations", () => {
    // The marker survives in the history entry; a back/forward from another
    // route into it has no panel mounted to carry the wait.
    expect(
      shouldShowNavigationProgress({
        state: "loading",
        currentUrl: url("/jobs"),
        nextUrl: url("/org/decisions?tab=log"),
        nextState: marked,
        hasSubmission: false,
      }),
    ).toBe(true);
    expect(
      shouldShowNavigationProgress({
        state: "loading",
        currentUrl: url("/decisions"),
        nextUrl: undefined,
        nextState: marked,
        hasSubmission: false,
      }),
    ).toBe(true);
  });
});

describe("shouldShowNavigationProgress with panel action markers", () => {
  const url = (path: string) => new URL(path, "https://matchwire.test");
  const marked = panelHandMoveState();
  const show = (current: string, next: string | undefined, nextState: unknown) =>
    shouldShowNavigationProgress({
      state: "loading",
      currentUrl: url(current),
      nextUrl: next === undefined ? undefined : url(next),
      nextState,
      hasSubmission: false,
    });

  it("skips the overlay for marked panel-only steps, closures and openings on the same page", () => {
    expect(
      show("/decisions?tab=slot&panel=slot:a", "/decisions?tab=slot&panel=slot:b", marked),
    ).toBe(false);
    expect(show("/decisions?tab=slot&panel=slot:a", "/decisions?tab=slot", marked)).toBe(false);
    expect(show("/pools/p-1", "/pools/p-1?panel=a", marked)).toBe(false);
  });

  it("shows the overlay for other pages, tabs, pagination and unknown destinations despite the panel marker", () => {
    // The marker survives in the history entry: a back/forward that lands on
    // it from elsewhere reads that page, with no panel drawn ahead of it.
    expect(show("/org/home", "/org/decisions?panel=advance:a", marked)).toBe(true);
    expect(show("/decisions?tab=log", "/decisions?tab=slot&panel=slot:a", marked)).toBe(true);
    expect(show("/pools/p-1?page=2&panel=a", "/pools/p-1?panel=a", marked)).toBe(true);
    expect(show("/decisions?panel=slot:a", undefined, marked)).toBe(true);
  });

  it("shows the overlay for unmarked panel navigation even with a tab marker", () => {
    for (const nextState of [undefined, null, {}, { mwPanelHandMove: false }]) {
      expect(
        show("/jobs/j-1/settings?panel=basics", "/jobs/j-1/settings?panel=brief", nextState),
      ).toBe(true);
    }
  });

  it("shows the overlay for marked submissions", () => {
    expect(
      shouldShowNavigationProgress({
        state: "submitting",
        currentUrl: url("/decisions?panel=slot:a"),
        nextUrl: url("/decisions?panel=slot:b"),
        nextState: marked,
        hasSubmission: true,
      }),
    ).toBe(true);
  });

  it("keeps marked panel navigation clear of overlays until idle even if navigation.location disappears", () => {
    const settledUrl = url("/decisions?tab=slot&panel=slot:a");
    const started = isExcludedNavigationInFlight({
      state: "loading",
      alreadyClassified: false,
      settledUrl,
      nextUrl: url("/decisions?tab=slot"),
      nextState: marked,
      hasSubmission: false,
    });
    expect(started).toBe(true);
    expect(
      isExcludedNavigationInFlight({
        state: "loading",
        alreadyClassified: started,
        settledUrl,
        nextUrl: undefined,
        nextState: undefined,
        hasSubmission: false,
      }),
    ).toBe(true);
  });
});

describe("isExcludedNavigationInFlight", () => {
  it("retains settings-only classification until idle after losing the destination", () => {
    const settledUrl = new URL("/profile?settings=account", "https://matchwire.test");
    const nextUrl = new URL("/profile?settings=notifications", "https://matchwire.test");
    const started = isExcludedNavigationInFlight({
      state: "loading",
      alreadyClassified: false,
      settledUrl,
      nextUrl,
      hasSubmission: false,
    });
    expect(started).toBe(true);
    expect(
      isExcludedNavigationInFlight({
        state: "loading",
        alreadyClassified: started,
        settledUrl,
        nextUrl: undefined,
        hasSubmission: false,
      }),
    ).toBe(true);
    expect(
      isExcludedNavigationInFlight({
        state: "idle",
        alreadyClassified: true,
        settledUrl,
        nextUrl: undefined,
        hasSubmission: false,
      }),
    ).toBe(false);
  });

  it("keeps marked in-page navigation clear of overlays until idle after losing navigation.location", () => {
    const settledUrl = new URL("/org/decisions?tab=advance", "https://matchwire.test");
    const nextUrl = new URL("/org/decisions?tab=log", "https://matchwire.test");
    const started = isExcludedNavigationInFlight({
      state: "loading",
      alreadyClassified: false,
      settledUrl,
      nextUrl,
      nextState: inPageMoveOptions().state,
      hasSubmission: false,
    });
    expect(started).toBe(true);
    // The tail: destination and its state both gone, state still loading.
    expect(
      isExcludedNavigationInFlight({
        state: "loading",
        alreadyClassified: started,
        settledUrl,
        nextUrl: undefined,
        nextState: undefined,
        hasSubmission: false,
      }),
    ).toBe(true);
    expect(
      isExcludedNavigationInFlight({
        state: "idle",
        alreadyClassified: true,
        settledUrl,
        nextUrl: undefined,
        nextState: undefined,
        hasSubmission: false,
      }),
    ).toBe(false);
    // Without the latch, the same tail is an unclassified pending move: scrim.
    expect(
      isExcludedNavigationInFlight({
        state: "loading",
        alreadyClassified: false,
        settledUrl,
        nextUrl: undefined,
        nextState: undefined,
        hasSubmission: false,
      }),
    ).toBe(false);
  });
});

function renderView(leaving: boolean): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <NavigationProgressView leaving={leaving} />
    </I18nextProvider>,
  );
}

describe("NavigationProgressView markup", () => {
  it("renders the canonical waveform path in two layers", () => {
    const brandSvg = readFileSync(join(repoRoot, "docs", "brand", "matchwire-symbol.svg"), "utf8");
    const canonicalPath = brandSvg.match(/ d="([^"]+)"/)?.[1];
    expect(canonicalPath).toBeTruthy();
    const markup = renderView(false);
    // Track and signal layers reuse the canonical path.
    expect(markup.split(`d="${canonicalPath}"`).length - 1).toBe(2);
    // The display cut uses stroke 5 and radius 3.2, not small-cut geometry.
    expect(markup).toContain('stroke-width="5"');
    expect(markup).toContain('r="3.2"');
  });

  it("uses geometry constants from the generated module", () => {
    const markup = renderView(false);
    expect(markup.split(`d="${SYMBOL_PATH_D}"`).length - 1).toBe(2);
    expect(markup.split(`stroke-width="${SYMBOL_STROKE_WIDTH}"`).length - 1).toBe(2);
    for (const pad of SYMBOL_PADS) {
      expect(markup).toContain(`<circle cx="${pad.cx}" cy="${pad.cy}" r="${pad.r}"`);
    }
  });

  it("blocks underlying controls with a full-screen scrim", () => {
    const markup = renderView(false);
    expect(markup).toContain("fixed inset-0");
    expect(markup).toContain("bg-bg/60");
    expect(markup).not.toContain("pointer-events-none");
  });

  it("exposes a status and visible text and hides the SVG from assistive technology", () => {
    const markup = renderView(false);
    expect(markup).toContain('role="status"');
    expect(markup).toContain("読み込み中…");
    expect(markup).toContain('tabindex="-1"');
    expect(markup).toContain('aria-hidden="true"');
    // Indeterminate progress must not expose a numeric value.
    expect(markup).not.toContain("aria-valuenow");
  });

  it("stops the signal layer for reduced motion (§12)", () => {
    const markup = renderView(false);
    expect(markup).toContain('pathLength="100"');
    expect(markup).toContain("animate-nav-signal");
    expect(markup).toContain("motion-reduce:animate-none");
    expect(markup).toContain("motion-reduce:transition-none");
  });

  it("uses only wire tokens without amber", () => {
    const markup = renderView(false);
    expect(markup).toContain("text-wire");
    expect(markup).toContain("text-wire-tint-strong");
    // Navigation feedback must use wire tokens and never decision amber.
    const source = readFileSync(join(componentsDir, "navigation-progress.tsx"), "utf8");
    expect(/amber/i.test(source)).toBe(false);
    expect(/amber/i.test(markup)).toBe(false);
  });

  it("fades to opacity-0 on leaving and uses opacity-100 while visible", () => {
    expect(renderView(true)).toContain("opacity-0");
    expect(renderView(false)).toContain("opacity-100");
  });
});

describe("NavigationProgress integration", () => {
  it("renders nothing in the initial idle state", () => {
    const Stub = createRoutesStub([{ path: "/", Component: () => <NavigationProgress /> }]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
    expect(markup).not.toContain('role="status"');
  });
});
