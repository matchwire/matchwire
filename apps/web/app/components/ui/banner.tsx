import {
  type AriaRole,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "./cn";
import { AlertIcon, CheckIcon } from "./icons";
import {
  NOTICE_AFTER_CLOSE_MS,
  overlayFaceIsOpen,
  subscribeOverlayClosing,
} from "./overlay-closing";
import { SENTENCE_WAITS_AT_MOST_MS, settleQueue, inCloseBeat } from "./page-settle";

type BannerVariant = "error" | "success";

export type BannerProps = {
  variant: BannerVariant;
  children: ReactNode;
  className?: string;
  /** Defaults to alert for errors and status for success; callers may override. */
  role?: AriaRole;
  "data-testid"?: string;
};

/** §4 semantic faces — measured *-text on *-tint pairs only (as Toast). */
const VARIANT_CLASSES: Record<BannerVariant, string> = {
  error: "border-error-text bg-error-tint text-error-text",
  success: "border-success-text bg-success-tint text-success-text",
};

const DEFAULT_ROLE: Record<BannerVariant, AriaRole> = {
  error: "alert",
  success: "status",
};

/**
 * An alert that entered the page as a face closed has not been announced: a
 * screen reader does not speak what sits under a modal, and when the face
 * closes it speaks the focus the face hands back, dropping a notice told in
 * the same instant. So an alert that entered behind an open face, or in the
 * beat of a face leaving (`page-settle.ts`), is drawn again
 * as a new node once the page has settled — same place, same words — and
 * that entry is the one that is spoken (D-370, D-442). One that entered
 * after the face left — within the closing interval, or with the load the
 * face was closed on — enters with no role until then, so it is spoken once.
 * The wait counts from the face leaving, or from the alert's own entry,
 * and ends after `SENTENCE_WAITS_AT_MOST_MS` whatever the page is doing; an
 * alert still under a lower face waits for that face to leave. An alert
 * hidden by something that is not a face (an open menu) owes nothing.
 *
 * A new node takes its children's state and the focus inside it with the old
 * one, so the drawing waits while a person's hand is in the alert: focus on
 * one of its controls, or a face one of its triggers opened (that face is
 * drawn outside the alert, so the trigger's `aria-expanded` is what tells).
 * Once focus has been still for `NOTICE_AFTER_CLOSE_MS` with the hand out, the
 * alert is drawn — a drawing in the instant focus lands elsewhere would not be
 * spoken. Focus falling to the body from the alert, or from a face it opened,
 * is not a hand leaving: the pressed control went disabled under it (D-386).
 */
function useRedrawnAfterClose(isAlert: boolean): {
  ref: RefObject<HTMLDivElement | null>;
  drawing: number;
  quiet: boolean;
} {
  const ref = useRef<HTMLDivElement | null>(null);
  const [drawing, setDrawing] = useState(0);
  // Without its role from the first node it renders, when it enters in a close's beat.
  const [quiet, setQuiet] = useState(
    () => isAlert && typeof document !== "undefined" && !overlayFaceIsOpen() && inCloseBeat(),
  );
  useLayoutEffect(() => {
    if (!isAlert) return;
    const hidden = (): boolean => ref.current?.closest('[aria-hidden="true"]') != null;
    const behindFace = overlayFaceIsOpen() && hidden();
    // An alert inside an open face, or under one it is not hidden by, is the face's.
    const inBeat = !overlayFaceIsOpen() && inCloseBeat();
    // Decided again as the entry commits, before the page paints: a face that
    // left in this same commit makes it the beat's.
    setQuiet(inBeat);
    if (!behindFace && !inBeat) return;
    let landedInside = false;
    let handWaiting = false;
    let focusStill: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = (): void => {};
    /** Whether focus at `focused` is a hand in the alert: on it, or in a face it opened. */
    const holds = (focused: EventTarget | null): boolean => {
      const alert = ref.current;
      return (
        alert != null &&
        (alert.contains(focused as Node | null) ||
          alert.querySelector('[aria-expanded="true"]') != null)
      );
    };
    /** Hidden by a face still open: the debt waits for that face to leave. */
    const underFace = (): boolean => overlayFaceIsOpen() && hidden();
    const draw = (): void => {
      if (underFace()) {
        clearTimeout(focusStill);
        handWaiting = false;
        awaitFaceLeaving();
        return;
      }
      const focused = document.activeElement;
      // On the body, focus has landed nowhere since: the last landing still tells.
      handWaiting = holds(focused) || (landedInside && focused === document.body);
      if (handWaiting) return;
      settled();
      setQuiet(false);
      setDrawing((count) => count + 1);
    };
    const queue = settleQueue<true>(draw);
    const waitFromNow = (): void => {
      const now = Date.now();
      queue.hold(true, now, now + SENTENCE_WAITS_AT_MOST_MS);
    };
    // Read on either edge of the closing interval: a face that leaves while
    // another face's interval still runs changes nothing it would announce.
    function awaitFaceLeaving(): void {
      unsubscribe();
      unsubscribe = subscribeOverlayClosing(() => {
        if (underFace()) return;
        unsubscribe();
        unsubscribe = () => {};
        waitFromNow();
      });
    }
    const onFocusMove = (event: FocusEvent): void => {
      landedInside = holds(event.target);
      if (!handWaiting) return;
      clearTimeout(focusStill);
      focusStill = setTimeout(draw, NOTICE_AFTER_CLOSE_MS);
    };
    const settled = (): void => {
      unsubscribe();
      queue.close();
      clearTimeout(focusStill);
      document.removeEventListener("focusin", onFocusMove, true);
    };
    if (behindFace) awaitFaceLeaving();
    else waitFromNow();
    document.addEventListener("focusin", onFocusMove, true);
    return settled;
  }, [isAlert]);
  return { ref, drawing, quiet };
}

/**
 * Inline action and form feedback. Errors represent typed refusals or form
 * failures; success confirms completion. Every semantic color is paired with
 * an icon or shape. Full-page route failures belong to `RouteErrorContent`.
 */
export function Banner({ variant, children, className, role, "data-testid": testId }: BannerProps) {
  const shownRole = role ?? DEFAULT_ROLE[variant];
  const redrawn = useRedrawnAfterClose(shownRole === "alert");
  return (
    <div
      key={redrawn.drawing}
      ref={redrawn.ref}
      role={redrawn.quiet ? undefined : shownRole}
      data-testid={testId}
      className={cn(
        "flex items-start gap-2 rounded-input border px-3 py-2 text-body",
        VARIANT_CLASSES[variant],
        className,
      )}
    >
      {variant === "error" ? (
        <AlertIcon className="mt-1 shrink-0" />
      ) : (
        <CheckIcon className="mt-1 shrink-0" />
      )}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
