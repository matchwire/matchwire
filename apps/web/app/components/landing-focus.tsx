import { useEffect, useRef } from "react";
import { type NavigateOptions, useLocation, useNavigation } from "react-router";
import { NAV_PROGRESS_FOCUS_SINK_ATTR } from "./navigation-progress";
import { resolveLandingTarget } from "./ui/landing-target";

/**
 * The landing after a submission. A form post whose answer is a
 * redirect — the 2FA activation leaving for `/org/auth` or `/org/ready`, the
 * invitation acceptance leaving for the staff home — unmounts the button that
 * held focus and mounts nothing in its place: focus falls to `document.body`,
 * a screen reader's cursor goes back to the top of the document and nothing
 * says where the person is now. The root scrim is neither the cause nor the
 * cure: it restores the previous element only when it survived, and after a
 * route move it never does (`navigation-progress.tsx`).
 *
 * One mechanism closes every such landing: once the navigation is idle, move
 * focus to the destination's heading, so the current place is read first and
 * the next arrow step enters the content (design README §12). It fires for
 * exactly three moves:
 *
 *   (a) a MUTATING submission (`formMethod` other than GET) that lands on a
 *       different pathname — the redirect landing. A post answered on the
 *       same pathname (the QR step of a 2FA registration, a field refusal)
 *       keeps its own focus owner: `FormErrorSummary`, the next field. A GET
 *       submission (a search box's debounced post, a role filter) is a lens
 *       change, never a landing.
 *   (b) a navigation whose `location.state` carries the `mwLanding` marker:
 *       a surface that moves itself after a fetcher completes (the invite
 *       modal's `?tab=invites`, the onboarding waiver's `navigate`) opts in
 *       with {@link landingOptions}, naming the element to land on or leaving
 *       the resolution to the destination.
 *   (c) a mutating submission answered on the SAME pathname whose pressed
 *       element (the hand, or the field Enter was pressed in) left with the
 *       answer — the next step of an entrance, a form replaced by its sent
 *       face. The last resort: two beats after idle, and only when
 *       nobody holds focus, so every nearer rule (the face's own field or
 *       box, `FormErrorSummary`, a section or frame landing, a door, an
 *       overlay's return, a confirm's trigger) has had its beat and wins.
 *
 * Exactly one of them acts on a settled navigation.
 *
 * The destination resolves to the marker's element, else the surface's
 * `[data-landing]`, else its first `h1` ({@link resolveLandingTarget}). The
 * landing yields when something other than `body` or the scrim already holds
 * focus — a destination that moved focus itself (a summary banner, a field)
 * is the owner. Scroll stays where `ScrollRestoration` and
 * `preventScrollReset` put it (`preventScroll: true`). Every ordinary `Link`
 * move keeps today's focus: the tab rails and pagers leave focus on the
 * pressed element, and that is right.
 */

export const LANDING_STATE_KEY = "mwLanding";

/** The marker as read off `location.state`: absent, or present with an optional target id. */
export interface LandingMark {
  marked: boolean;
  targetId?: string;
}

/** Read the `mwLanding` marker off a navigation's `location.state`. */
export function readLandingMark(state: unknown): LandingMark {
  if (typeof state !== "object" || state === null || !(LANDING_STATE_KEY in state)) {
    return { marked: false };
  }
  const value = (state as Record<string, unknown>)[LANDING_STATE_KEY];
  if (value === true) return { marked: true };
  if (typeof value === "string" && value !== "") return { marked: true, targetId: value };
  return { marked: false };
}

/**
 * The options a surface spreads into `navigate` / `setSearchParams` after a
 * fetcher completes: the marker, optionally naming the element to land on.
 * Spread it beside the move's other options (`preventScrollReset`, or the
 * in-page marker — the two markers share one `state` object).
 */
export function landingOptions(targetId?: string): Pick<NavigateOptions, "state"> {
  return { state: { [LANDING_STATE_KEY]: targetId ?? true } };
}

/**
 * Whether a navigation that just returned to idle is a landing: a mutating
 * submission that changed the pathname, or a move carrying the marker.
 */
export function shouldLandAfterNavigation({
  formMethod,
  fromPathname,
  toPathname,
  toState,
}: {
  /** The navigation's `formMethod` while it was pending; undefined for a plain move. */
  formMethod: string | undefined;
  fromPathname: string;
  toPathname: string;
  toState: unknown;
}): boolean {
  if (readLandingMark(toState).marked) return true;
  if (formMethod === undefined) return false;
  if (formMethod.toUpperCase() === "GET") return false;
  return fromPathname !== toPathname;
}

/** True when nothing a person chose holds focus: body, or the scrim's focus sink. */
export function focusIsUnclaimed(doc: Document): boolean {
  const active = doc.activeElement;
  if (active === null || active === doc.body) return true;
  if (!active.isConnected) return true;
  return active.hasAttribute(NAV_PROGRESS_FOCUS_SINK_ATTR);
}

/** How many two-beat rounds the third arm waits for a fading scrim to hand focus back. */
const SCRIM_WAIT_ROUNDS = 30;

/** True while the navigation scrim, shown or fading, holds focus. */
function scrimHoldsFocus(doc: Document): boolean {
  return doc.activeElement?.hasAttribute(NAV_PROGRESS_FOCUS_SINK_ATTR) === true;
}

/**
 * The beat an opened face waits before it moves focus (a frame, then a task —
 * `OVERLAY_OPEN_FOCUS_DELAY`'s, written here because the root's closure is
 * every entrance's and may not carry the overlay modules). Returns the cancel.
 */
export function afterBeat(run: () => void): () => void {
  let task: ReturnType<typeof setTimeout> | undefined;
  const frame = requestAnimationFrame(() => {
    task = setTimeout(run, 0);
  });
  return () => {
    cancelAnimationFrame(frame);
    clearTimeout(task);
  };
}

/** Two beats: every nearer rule has had its one when `run` fires. Returns the cancel. */
function afterTwoBeats(run: () => void): () => void {
  let cancel = afterBeat(() => {
    cancel = afterBeat(run);
  });
  return () => cancel();
}

/**
 * A focus decision that waits out the navigation scrim. The first
 * look comes one `step` after the call. While the scrim, shown or fading,
 * holds focus, the look comes again one `step` later, at most `rounds` times.
 * When no scrim held focus at the call or at any look, `decide` runs at the
 * first look. When one did, `decide` runs one `settle` after it has let
 * focus go (it left the page, or handed focus back as it left, or a person
 * moved focus while it faded) or after the last round, so
 * the scrim's removal is behind the page before anything takes focus: the
 * order a screen reader follows on a fetcher send, where only the pressed
 * hand leaves before the face takes focus. Returns the cancel.
 */
export function afterScrimLeaves(
  {
    step,
    rounds,
    settle,
  }: {
    step: (run: () => void) => () => void;
    rounds: number;
    settle: (run: () => void) => () => void;
  },
  decide: () => void,
): () => void {
  let left = rounds;
  // A scrim that leaves before the first look still counts: the waiter that
  // looks less often must not decide on its first look ahead of one that saw
  // it leave.
  let waited = scrimHoldsFocus(document);
  let cancel: () => void = () => {};
  const look = () => {
    if (scrimHoldsFocus(document) && left > 0) {
      left -= 1;
      waited = true;
      cancel = step(look);
    } else if (waited) {
      cancel = settle(decide);
    } else {
      decide();
    }
  };
  cancel = step(look);
  return () => cancel();
}

/**
 * The root's one landing effect: subscribes to `useNavigation` and
 * `useLocation` only (background fetchers never land), remembers the
 * departure pathname and whether the pending navigation was a submission,
 * and applies the rule above when the navigation is idle again.
 */
export function LandingFocus() {
  const navigation = useNavigation();
  const location = useLocation();
  // The last settled history entry: React Router can commit the destination
  // one render before the state returns to idle, so the departure is read
  // from here, never from `location` while pending.
  const settledRef = useRef({ key: location.key, pathname: location.pathname });
  // The submission's method, seen while the navigation was pending: visible
  // while submitting and kept on the navigation through the redirect's
  // loading phase. A plain move shows none.
  const pendingFormMethodRef = useRef<string | undefined>(undefined);
  // What held focus when the pending submission was first seen: the pressed
  // hand, or the field Enter was pressed in.
  const pressedRef = useRef<Element | null>(null);
  // The third arm's deferred look, dropped when the next navigation starts
  // (its own landing decides) or the root unmounts.
  const cancelLookRef = useRef<() => void>(undefined);
  useEffect(() => () => cancelLookRef.current?.(), []);

  useEffect(() => {
    // Whatever moved — a new navigation, even one settling idle to idle with
    // no loader to run — supersedes a look still waiting.
    cancelLookRef.current?.();
    cancelLookRef.current = undefined;
    if (navigation.state !== "idle") {
      // Overwritten on every pending render: React Router keeps the
      // submission on the navigation through its redirect's loading phase,
      // and a Link pressed over a pending post replaces it with a plain move.
      if (pendingFormMethodRef.current === undefined && navigation.formMethod !== undefined) {
        pressedRef.current = document.activeElement;
      }
      pendingFormMethodRef.current = navigation.formMethod;
      return;
    }
    const departure = settledRef.current;
    const formMethod = pendingFormMethodRef.current;
    const pressed = pressedRef.current;
    pendingFormMethodRef.current = undefined;
    pressedRef.current = null;
    // The same history entry settling again (the first render, a
    // revalidation) is no landing; a new entry is one navigation that landed.
    if (location.key === departure.key) return;
    settledRef.current = { key: location.key, pathname: location.pathname };
    if (
      shouldLandAfterNavigation({
        formMethod,
        fromPathname: departure.pathname,
        toPathname: location.pathname,
        toState: location.state,
      })
    ) {
      if (focusIsUnclaimed(document)) {
        resolveLandingTarget(document, readLandingMark(location.state).targetId)?.focus({
          preventScroll: true,
        });
      }
      return;
    }
    // (c) A post answered on the same page whose pressed element left with
    // the answer. The last resort: it reads the focus one beat after the beat
    // every nearer rule waits, so a face that places its own focus (a section,
    // a door, a sent box, a confirm's trigger) is found holding it and nothing
    // moves. A send started from the scrim remembers no pressed element.
    if (
      formMethod === undefined ||
      formMethod.toUpperCase() === "GET" ||
      pressed === null ||
      pressed.hasAttribute(NAV_PROGRESS_FOCUS_SINK_ATTR)
    ) {
      return;
    }
    // The scrim still fading out holds focus for the element it will hand
    // back (the next step's own field, focused under it); its leaving
    // decides, so the look waits for it. Once it has left, two more beats
    // pass before the look decides: a sent box waiting out the same scrim
    // takes focus one beat after it leaves, and is found holding it.
    cancelLookRef.current = afterScrimLeaves(
      { step: afterTwoBeats, rounds: SCRIM_WAIT_ROUNDS, settle: afterTwoBeats },
      () => {
        if (pressed.isConnected) return;
        if (focusIsUnclaimed(document)) {
          resolveLandingTarget(document)?.focus({ preventScroll: true });
        }
      },
    );
  }, [navigation.state, navigation.formMethod, location]);

  return null;
}
