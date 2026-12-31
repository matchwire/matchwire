import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigation } from "react-router";
import { isInPageMove } from "../lib/in-page-move";
import { isPanelHandMove } from "../lib/panel-hand-move";
import { isSettingsOnlyChange } from "../lib/settings-revalidate";
import { SYMBOL_PADS, SYMBOL_PATH_D, SYMBOL_STROKE_WIDTH } from "./brand-geometry.generated";
import { cn } from "./ui/cn";
import { NAV_PROGRESS_FOCUS_SINK_ATTR } from "./ui/landing-target";
import { LAYER } from "./ui/layers";

/**
 * Singleton app-level navigation indicator. During loader or action navigation,
 * a full-screen scrim blocks underlying interaction while a signal traverses
 * the brand-symbol track described in `docs/brand/README.md`.
 *
 * - Subscribe only to `useNavigation`; background fetchers do not trigger it.
 * - In-page saves ride fetchers; the scrim belongs to document transitions
 *   only (design README §1-6). A same-route `?tab=` switch marked with
 *   `inPageMoveOptions()` (`lib/in-page-move.ts`) is excluded too and shows
 *   its wait inside its own panel. So is a person's step or close on
 *   the list-over-detail panel (`lib/panel-hand-move.ts`): the panel has drawn
 *   where it leads by the time the router waits, and no wait is left to show.
 * - Wait 150ms to avoid flicker, then fade when navigation returns idle.
 * - Keep timing in a framework-free state machine testable with fake timers.
 */

export const NAV_PROGRESS_DELAY_MS = 150;
export const NAV_PROGRESS_FADE_MS = 200;

export type NavProgressPhase = "hidden" | "visible" | "leaving";

export { NAV_PROGRESS_FOCUS_SINK_ATTR };

export interface NavProgressMachine {
  setActive: (active: boolean) => void;
  /** Reports that the visible scrim is on the page. Only then does an end fade it. */
  drawn: () => void;
  dispose: () => void;
}

/**
 * Framework-free timing machine: sustained activity reveals after 150ms, idle
 * begins a 200ms fade, and completion hides it. Activity ending before the
 * delay never becomes visible; activity during fade restores visibility at once.
 * Activity can also end after the delay and before React has drawn the scrim.
 * That end goes straight back to hidden: a scrim mounted after the wait would
 * take focus from the landing and give it back over whoever holds it by then.
 */
export function createNavProgressMachine(
  onPhase: (phase: NavProgressPhase) => void,
): NavProgressMachine {
  let phase: NavProgressPhase = "hidden";
  let onPage = false;
  let delayTimer: ReturnType<typeof setTimeout> | undefined;
  let fadeTimer: ReturnType<typeof setTimeout> | undefined;

  const transition = (next: NavProgressPhase): void => {
    if (next === phase) return;
    phase = next;
    if (next === "hidden") onPage = false;
    onPhase(next);
  };

  return {
    setActive(active) {
      if (active) {
        if (fadeTimer !== undefined) {
          clearTimeout(fadeTimer);
          fadeTimer = undefined;
        }
        if (phase === "leaving") {
          transition("visible");
        } else if (phase === "hidden" && delayTimer === undefined) {
          delayTimer = setTimeout(() => {
            delayTimer = undefined;
            transition("visible");
          }, NAV_PROGRESS_DELAY_MS);
        }
      } else {
        if (delayTimer !== undefined) {
          clearTimeout(delayTimer);
          delayTimer = undefined;
        }
        if (phase === "visible" && !onPage) {
          transition("hidden");
        } else if (phase === "visible") {
          transition("leaving");
          fadeTimer = setTimeout(() => {
            fadeTimer = undefined;
            transition("hidden");
          }, NAV_PROGRESS_FADE_MS);
        }
      }
    },
    drawn() {
      if (phase === "visible") onPage = true;
    },
    dispose() {
      if (delayTimer !== undefined) clearTimeout(delayTimer);
      if (fadeTimer !== undefined) clearTimeout(fadeTimer);
      delayTimer = undefined;
      fadeTimer = undefined;
    },
  };
}

export function isPendingNavigation(state: "idle" | "loading" | "submitting"): boolean {
  return state !== "idle";
}

/**
 * Three moves are not document transitions and never get the scrim: the
 * settings query parameter selecting an overlay panel, an
 * in-page move whose `location.state` carries the `mwInPageMove` marker — a same-route `?tab=`
 * switch whose surface shows its own
 * waiting face — and a panel hand's move, marked `mwPanelHandMove`, whose
 * destination the panel has already drawn. A marker counts only while the
 * pathname stays: it lives on in the history entry, and a back/forward from
 * ANOTHER route into that entry has no panel mounted to show the wait, so
 * it keeps the scrim. The in-page marker counts for the unchanged address too,
 * because its surface shows that wait like any other. The panel hand's marker
 * counts for a `?panel=`-only change alone. Keep the blocking scrim for real
 * route moves, for an unmarked reload of the same address and for every
 * submission, marker or not.
 */
export function shouldShowNavigationProgress({
  state,
  currentUrl,
  nextUrl,
  nextState,
  hasSubmission,
}: {
  state: "idle" | "loading" | "submitting";
  currentUrl: URL;
  nextUrl: URL | undefined;
  nextState?: unknown;
  hasSubmission: boolean;
}): boolean {
  if (!isPendingNavigation(state)) return false;
  if (hasSubmission || nextUrl === undefined) return true;
  if (currentUrl.pathname === nextUrl.pathname && isInPageMove(nextState)) return false;
  if (currentUrl.href === nextUrl.href) return true;
  if (isPanelHandMove(currentUrl, nextUrl, nextState)) return false;
  return !isSettingsOnlyChange(currentUrl, nextUrl);
}

/**
 * Once a navigation is classified as excluded (settings-only, in-page or a panel hand's), keep
 * that classification until idle. React Router may clear the destination
 * before its state settles; classifying that tail again would flash the
 * global scrim.
 */
export function isExcludedNavigationInFlight({
  state,
  alreadyClassified,
  settledUrl,
  nextUrl,
  nextState,
  hasSubmission,
}: {
  state: "idle" | "loading" | "submitting";
  alreadyClassified: boolean;
  settledUrl: URL;
  nextUrl: URL | undefined;
  nextState?: unknown;
  hasSubmission: boolean;
}): boolean {
  if (state === "idle") return false;
  if (alreadyClassified) return true;
  return !shouldShowNavigationProgress({
    state,
    currentUrl: settledUrl,
    nextUrl,
    nextState,
    hasSubmission,
  });
}

function locationUrl(location: { pathname: string; search: string; hash: string }): URL {
  return new URL(
    `${location.pathname}${location.search}${location.hash}`,
    "https://matchwire.invalid",
  );
}

/**
 * Blocking overlay isolated for markup tests. The scrim receives pointer events
 * and holds focus so interaction cannot pass to underlying UI. A wire-colored
 * signal travels over the tinted track. Reduced-motion removes dash animation,
 * leaving the complete static symbol and status text.
 */
export function NavigationProgressView({
  leaving,
  ended = false,
}: {
  leaving: boolean;
  /** Whether the navigation is over. Read at mount: a scrim born after its wait draws nothing. */
  ended?: boolean;
}) {
  const { t } = useTranslation("common");
  const overlayRef = useRef<HTMLDivElement | null>(null);
  // The delay and the end of the navigation can reach React in one render.
  // The phase returns to hidden only in the effects after it.
  const [bornLate] = useState(ended);

  // Use the overlay as a focus sink, then restore the prior element only if it
  // survives navigation. Route transitions commonly remove it.
  useEffect(() => {
    if (overlayRef.current === null) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    overlayRef.current.focus({ preventScroll: true });
    return () => {
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  if (bornLate) return null;
  return (
    <div
      ref={overlayRef}
      role="status"
      data-testid="navigation-progress"
      {...{ [NAV_PROGRESS_FOCUS_SINK_ATTR]: "" }}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Tab") event.preventDefault();
      }}
      onMouseDown={(event) => event.preventDefault()}
      // Same layer as the modal faces and drawn before their portals in DOM
      // order, so a layer left open across a navigation stays above the
      // veil (docs/design/README.md §8 stacking order, open question).
      className={cn(
        LAYER.layer,
        "fixed inset-0 flex flex-col items-center justify-center gap-4 bg-bg/60 outline-none backdrop-blur-xs transition-opacity duration-200 motion-reduce:transition-none",
        leaving ? "opacity-0" : "opacity-100",
      )}
    >
      <svg aria-hidden="true" viewBox="0 0 48 48" className="size-16 text-wire">
        {/* Tinted track uses the canonical display-cut path from the generated
            single source (`pnpm brand`). Shape, ratio, and pad
            positions stay fixed; animation may change only signal dash offset
            and fade. */}
        <path
          d={SYMBOL_PATH_D}
          className="text-wire-tint-strong"
          fill="none"
          stroke="currentColor"
          strokeWidth={SYMBOL_STROKE_WIDTH}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Dash geometry lives in app.css keyframes so reduced motion becomes static. */}
        <path
          d={SYMBOL_PATH_D}
          pathLength={100}
          className="animate-nav-signal motion-reduce:animate-none"
          fill="none"
          stroke="currentColor"
          strokeWidth={SYMBOL_STROKE_WIDTH}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Both endpoint pads remain wire-colored. */}
        {SYMBOL_PADS.map((pad) => (
          <circle
            key={`${pad.cx},${pad.cy}`}
            cx={pad.cx}
            cy={pad.cy}
            r={pad.r}
            fill="currentColor"
          />
        ))}
      </svg>
      <span className="text-fg-faint text-sub">{t("navigationProgress.label")}</span>
    </div>
  );
}

/** Connects `useNavigation` to one state machine and one root-layout view. */
export function NavigationProgress() {
  const navigation = useNavigation();
  const location = useLocation();
  // React Router can commit the destination location one render before its
  // navigation state returns to idle. Preserve the last settled URL so that
  // the tail of a settings-only move is not mistaken for same-URL revalidation.
  const settledLocationRef = useRef(location);
  const excludedNavigationRef = useRef(false);
  const [phase, setPhase] = useState<NavProgressPhase>("hidden");
  // The stable state setter lets each component instance retain one machine.
  const [machine] = useState(() => createNavProgressMachine(setPhase));
  const hasSubmission =
    navigation.formData !== undefined ||
    navigation.json !== undefined ||
    navigation.text !== undefined;

  useEffect(() => {
    excludedNavigationRef.current = isExcludedNavigationInFlight({
      state: navigation.state,
      alreadyClassified: excludedNavigationRef.current,
      settledUrl: locationUrl(settledLocationRef.current),
      nextUrl: navigation.location === undefined ? undefined : locationUrl(navigation.location),
      nextState: navigation.location?.state,
      hasSubmission,
    });
    if (navigation.state === "idle") settledLocationRef.current = location;
    machine.setActive(isPendingNavigation(navigation.state) && !excludedNavigationRef.current);
  }, [hasSubmission, location, machine, navigation.location, navigation.state]);
  // After the effect above: a navigation that is already over must end first.
  useEffect(() => {
    if (phase === "visible") machine.drawn();
  }, [machine, phase]);
  useEffect(() => () => machine.dispose(), [machine]);

  if (phase === "hidden") return null;
  return (
    <NavigationProgressView leaving={phase === "leaving"} ended={navigation.state === "idle"} />
  );
}
