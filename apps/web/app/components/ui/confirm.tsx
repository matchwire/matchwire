import { Slot } from "radix-ui";
import { type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./button";
import { cn } from "./cn";
import {
  focusIsStillOwed,
  frameAround,
  landWhereTheDoorSat,
  watchTheReturn,
} from "./overlay-close-focus";
import { escapeIsUsedInside } from "./overlay-escape";
import { OVERLAY_OPEN_FOCUS_DELAY } from "./overlay-open-focus";
import { dropThePressRepeatsOn } from "./press-repeats";

/**
 * Inline two-step confirmation (idle ⇄ armed) — the one hand-rolled
 * primitive: Radix has no inline equivalent (AlertDialog is modal, and every
 * existing site confirms in place). The idle face is the consumer's trigger
 * element, injected with an arming onClick and `type="button"` via Slot so a
 * surrounding Form's implicit Enter submission can never skip the
 * confirmation. The armed face shows the question, the consumer's confirm
 * controls (which own the action AND its color — this file carries no amber),
 * and a cancel button that takes initial focus (never the destructive
 * control). With a question the face is a non-modal `role="alertdialog"`
 * NAMED by that question, so entering it reads the question and the
 * destination in one breath; without one it stays a plain band (a dialog
 * without a name is worse than none). The question's line folds anywhere
 * (D-316): a consumer hands in a sentence that carries a typed name, and the
 * face sits in rows that cannot make it narrower. The two focus moves — onto cancel when
 * arming, back onto the trigger when cancelling — are deferred by the shared
 * `OVERLAY_OPEN_FOCUS_DELAY`: each face replaces the other's DOM, and WebKit
 * builds a freshly inserted node's accessibility object a tick late, so a
 * focus moved in the activation's own task is never announced (D-245,
 * D-246). Escape while focus is inside the armed face disarms and returns
 * focus to the trigger WITHOUT dismissing a surrounding overlay: the
 * document-level capture listener registers on mount — before an enclosing
 * Radix layer's, effects being child-first — and prevents the default so
 * DismissableLayer skips its own dismissal (the one-layer-per-Escape rule).
 * That ordering is a MOUNT-TIME property: render the Confirm with the
 * overlay's content, not conditionally after the overlay is already open —
 * a later mount registers after the layer and armed Escape would close the
 * panel first (keep the element mounted and gate `armed` instead).
 *
 * A trigger that is CHANGED rather than pressed (a native select whose new
 * value is the thing to confirm) passes `triggerArms={false}`: the idle face then
 * renders the trigger untouched — no arming onClick, no `type="button"` —
 * and the consumer arms through the controlled `armed` prop from its own
 * change handler. The trigger still owns the focus return on cancel.
 * A face folded with focus inside it and no cancel pressed (the send of the
 * pressed confirm was accepted) hands that focus on ({@link returnAfterFold}).
 */
export type ConfirmProps = {
  /** Idle face — a single element; Slot injects the arming onClick + type="button". */
  trigger: ReactElement;
  /**
   * Whether a click on the trigger arms (default). `false` leaves the trigger
   * as given — for a select that arms through `armed` on its own change.
   */
  triggerArms?: boolean;
  /** Question shown while armed (optional). */
  question?: ReactNode;
  /** Armed-face confirm controls — the consumer's submit/danger button or Form. */
  children: ReactNode;
  /** Defaults to common:action.cancel. */
  cancelLabel?: string;
  /** Armed-face border: danger = §4 destructive confirmation (border-error-text). */
  variant?: "row" | "danger";
  /** Controlled arming (e.g. a row list keeping a single armed row). */
  armed?: boolean;
  onArmedChange?: (armed: boolean) => void;
  onCancel?: () => void;
  className?: string;
};

/** Counts every focus move a face asks for: a fold's return yields to a later one. */
let movesAsked = 0;

/** One opening beat, then one task: after every hand that asked for that beat. */
function afterTheBeatsHands(run: () => void): () => void {
  const armedOn = document;
  let task: ReturnType<typeof setTimeout> | undefined;
  const cancelBeat = OVERLAY_OPEN_FOCUS_DELAY(() => {
    task = setTimeout(() => {
      if (globalThis.document === armedOn) run();
    }, 0);
  });
  return () => {
    cancelBeat();
    if (task !== undefined) clearTimeout(task);
  };
}

/**
 * After the beat below, a focus nobody holds goes to the returned trigger, the
 * seat of the cancel's return (D-246); a trigger closed for its own send takes
 * it as it comes back within reach, unless someone placed the focus first,
 * and the page is not scrolled to it: the person may have scrolled away
 * while the answer was coming (D-435).
 * The trigger is then watched (`watchTheReturn`): leaving with the answer, it
 * hands the focus to its frame, else the page's heading, as does a trigger
 * gone before the beat. The pressing key's repeats skip it (D-408). The beat
 * is the opening beat plus a task, so a hand the same press armed places
 * first; a face asking for a move later wins. Returns the cancel (D-410).
 */
function returnAfterFold(trigger: HTMLElement | null): () => void {
  const pathname = window.location.pathname;
  const frame = frameAround(trigger);
  const mine = ++movesAsked;
  const stillMine = () => movesAsked === mine && window.location.pathname === pathname;
  if (trigger !== null) dropThePressRepeatsOn(trigger);
  const landWhereItStood = (): void => {
    const before = document.activeElement;
    landWhereTheDoorSat(frame, pathname);
    if (document.activeElement !== before) watchTheReturn(pathname);
  };
  const take = (door: HTMLElement, options?: FocusOptions): boolean => {
    door.focus(options);
    if (document.activeElement !== door) return false;
    watchTheReturn(pathname);
    return true;
  };
  let stopWaiting: (() => void) | undefined;
  const cancelBeat = afterTheBeatsHands(() => {
    if (!stillMine()) return;
    if (trigger === null || !trigger.isConnected) {
      landWhereItStood();
      return;
    }
    if (!focusIsStillOwed(trigger) || take(trigger)) return;
    const observer = new MutationObserver(() => {
      if (!trigger.isConnected) {
        stop();
        OVERLAY_OPEN_FOCUS_DELAY(landWhereItStood);
        return;
      }
      if (trigger.matches(":disabled")) return;
      stop();
      if (stillMine() && focusIsStillOwed(trigger)) take(trigger, { preventScroll: true });
    });
    // Any focus that lands is the person's, or another hand's: the wait is over.
    const stop = (): void => {
      observer.disconnect();
      document.removeEventListener("focusin", stop, true);
    };
    stopWaiting = stop;
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
    document.addEventListener("focusin", stop, true);
  });
  return () => {
    cancelBeat();
    stopWaiting?.();
  };
}

export function Confirm({
  trigger,
  triggerArms = true,
  question,
  children,
  cancelLabel,
  variant = "row",
  armed,
  onArmedChange,
  onCancel,
  className,
}: ConfirmProps) {
  const { t } = useTranslation("common");
  const questionId = useId();
  const [internalArmed, setInternalArmed] = useState(false);
  const resolvedArmed = armed ?? internalArmed;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  // The Escape listener is mount-stable; it reads the live state through refs.
  const armedStateRef = useRef(resolvedArmed);
  // Read as the fold renders, the last moment the face is on the page: the
  // commit takes the focused hand away and leaves `body` to every later read.
  const foldedUnderFocusRef = useRef(false);
  if (armedStateRef.current && !resolvedArmed) {
    foldedUnderFocusRef.current = containerRef.current?.contains(document.activeElement) === true;
  }
  armedStateRef.current = resolvedArmed;
  const cancelFnRef = useRef<() => void>(() => undefined);
  // Focus moves only on armed TRANSITIONS — a surface mounted already-armed
  // (a controlled demo, a restored list) must not steal page focus.
  const prevArmedRef = useRef(resolvedArmed);
  const returnFocusRef = useRef(false);
  const cancelFoldReturnRef = useRef<(() => void) | undefined>(undefined);

  const setArmed = (next: boolean) => {
    if (armed === undefined) setInternalArmed(next);
    onArmedChange?.(next);
  };

  const cancel = () => {
    returnFocusRef.current = true;
    setArmed(false);
    onCancel?.();
  };
  cancelFnRef.current = cancel;

  useEffect(() => {
    const prev = prevArmedRef.current;
    prevArmedRef.current = resolvedArmed;
    if (!prev && resolvedArmed) {
      // The press that armed is spent: its repeats would press the cancel
      // the focus is about to land on, and then the trigger again.
      dropThePressRepeatsOn(document);
      movesAsked += 1;
      cancelFoldReturnRef.current?.();
      cancelFoldReturnRef.current = undefined;
      // The cleanup cancels the pending move when the face leaves inside the
      // tick (Escape, an outside disarm, unmount): nothing is focused then.
      return OVERLAY_OPEN_FOCUS_DELAY(() => {
        if (focusIsStillOwed(cancelRef.current)) cancelRef.current?.focus();
      });
    }
    if (prev && !resolvedArmed && returnFocusRef.current) {
      returnFocusRef.current = false;
      movesAsked += 1;
      return OVERLAY_OPEN_FOCUS_DELAY(() => {
        if (focusIsStillOwed(triggerRef.current)) triggerRef.current?.focus();
      });
    }
    if (prev && !resolvedArmed && foldedUnderFocusRef.current) {
      // No cleanup: a trigger that leaves inside the beat is still answered.
      cancelFoldReturnRef.current = returnAfterFold(triggerRef.current);
    }
    return undefined;
  }, [resolvedArmed]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !armedStateRef.current) return;
      // A key the input method is using in a field of the armed face (the
      // reason for a cancellation) is not a disarm.
      if (escapeIsUsedInside(event)) return;
      const container = containerRef.current;
      const isFocusOutsideArmedFace =
        container === null || !(event.target instanceof Node) || !container.contains(event.target);
      if (isFocusOutsideArmedFace) {
        return;
      }
      // Consume the key entirely: preventDefault makes an enclosing Radix
      // layer skip its dismissal, stopImmediatePropagation covers everything
      // registered after this mount-time listener.
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelFnRef.current();
    };
    document.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => document.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, []);

  if (!resolvedArmed) {
    if (!triggerArms) {
      // The ref alone: the consumer arms on its own change, and the trigger
      // keeps its element's own type and click.
      return <Slot.Root ref={triggerRef}>{trigger}</Slot.Root>;
    }
    return (
      // The spread carries type="button" past Slot's HTMLAttributes typing so
      // a bare <button> trigger cannot implicitly submit a surrounding Form.
      <Slot.Root ref={triggerRef} onClick={() => setArmed(true)} {...{ type: "button" }}>
        {trigger}
      </Slot.Root>
    );
  }
  return (
    <div
      ref={containerRef}
      data-confirm-armed="true"
      // The name attributes exist only with a question: a plain band otherwise.
      {...(question === undefined ? {} : { role: "alertdialog", "aria-labelledby": questionId })}
      className={cn(
        "flex flex-col gap-2 rounded-input border bg-surface p-3",
        variant === "danger" ? "border-error-text" : "border-border",
        className,
      )}
    >
      {question === undefined ? null : (
        <p id={questionId} className="wrap-anywhere m-0 text-body text-fg">
          {question}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {children}
        <Button ref={cancelRef} variant="ghost" data-confirm-cancel="true" onClick={cancel}>
          {cancelLabel ?? t("action.cancel")}
        </Button>
      </div>
    </div>
  );
}
