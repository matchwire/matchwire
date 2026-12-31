import { Dialog as DialogPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { CloseButton } from "./close-button";
import { cn } from "./cn";
import { LAYER } from "./layers";
import { OverlayOpenerMemory, useOverlayCloseFocus } from "./overlay-close-focus";
import { leaveUsedEscape, OverlayEscape, useOverlayEscapeSeat } from "./overlay-escape";
import { type OverlayOpenFocusTarget, overlayOpenAutoFocus } from "./overlay-open-focus";

/**
 * Retokened Radix Dialog. Radix supplies the focus trap, portal, Escape and
 * overlay close. Omitting entry animation keeps motion minimal and inherently
 * respects reduced-motion preferences. Destructive confirmations compose a
 * danger Button in the footer. The `wide` variant hosts the settings modal: a full-screen face
 * below `sm`, and from `sm` a settings-grade
 * card of FIXED geometry — 896px × `min(44rem,100svh-5rem)` — independent of
 * content and data arrival, so tab switches never move the frame. The card
 * carries no padding of its own: the consumer owns the header band, the nav
 * rail, and the panel that scrolls internally. The default (centred) card
 * never grows past the small viewport's height (`max-h-svh`): what does not
 * fit scrolls inside the card as a whole (`overflow-y-auto`, the `Sheet`
 * shape), so the title and × Close are in view when it opens and the
 * footer is reached by scrolling. A card that fits keeps its box and shows
 * no scrollbar (D-283).
 */

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export type DialogContentProps = ComponentProps<typeof DialogPrimitive.Content> & {
  /** `wide` = settings-modal geometry (mobile full screen, desktop wide card). */
  variant?: "default" | "wide";
  /** Names the opening focus; default = first non-link tabbable (`overlay-open-focus.ts`). */
  openFocusTarget?: OverlayOpenFocusTarget;
};

/**
 * The one close control every centred modal and the settings modal share:
 * `CloseButton` reading × Close (D-237), the ghost `sm` Button box on a
 * fine pointer and the finger's 44-high box on a coarse one (the Button
 * face's `.coarse-hit-height`, D-296; the word keeps it wider than 44). It
 * sits 12px in; the coarse box is anchored 8px in so it grows
 * AROUND the face and stays inside the header band: anchored deeper, the 44px
 * box reached into the settings modal's tab strip below `sm` and crossed the
 * tabs under it (D-064 forbids that overlap). `DialogTitle` itself reserves
 * the control's width plus 8px on its right (`pr-28`), so a consumer that
 * draws the title without `DialogHeader` is covered too.
 */
function DialogCloseButton() {
  return (
    <DialogPrimitive.Close asChild>
      <CloseButton
        data-testid="dialog-close"
        className="absolute top-3 right-3 text-fg-muted pointer-coarse:top-2 pointer-coarse:right-2"
      />
    </DialogPrimitive.Close>
  );
}

export function DialogContent({
  className,
  children,
  variant = "default",
  onOpenAutoFocus,
  onCloseAutoFocus,
  ref,
  onEscapeKeyDown,
  openFocusTarget,
  ...props
}: DialogContentProps) {
  // The opening focus lands one tick after the face is painted (§12, D-245).
  const openAutoFocus = overlayOpenAutoFocus(onOpenAutoFocus, openFocusTarget);
  // Closed, focus returns to what held it when the face appeared, unless the
  // consumer names a destination of its own (§12, D-361).
  const closeFocus = useOverlayCloseFocus(onCloseAutoFocus, ref);
  // Under a toast fired after the face opened, Escape is still the face's;
  // on either road, a key used inside the face is not a close
  // (`overlay-escape.ts`).
  const escapeSeat = useOverlayEscapeSeat();
  if (variant === "wide") {
    return (
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={cn(LAYER.scrim, "fixed inset-0 bg-bg/60")} />
        {/*
         * The content element is a transparent positioning frame; the
         * inner card owns the scroll. From `sm` the frame lets a press in
         * its margins through to the scrim, which Radix reads as a press
         * outside and closes — the same close as × Close and Escape.
         * Radix writes `pointer-events: auto` inline on an open modal's
         * content, and an inline value outranks a plain class, so the
         * frame's `none` is the important spelling: the one a class can
         * win with, and one a caller's `style` cannot undo. Below `sm` the
         * frame is as wide as the card it holds (`w-screen`, for the reason
         * written on the card): pinned to both edges it would be narrower
         * than the card by the scrollbar gutter.
         */}
        <DialogPrimitive.Content
          aria-modal="true"
          className={cn(
            LAYER.layer,
            "pointer-events-none! fixed inset-y-0 left-0 flex w-screen flex-col sm:right-0 sm:w-auto sm:items-center sm:justify-center sm:p-10",
          )}
          onOpenAutoFocus={openAutoFocus}
          ref={closeFocus.face}
          onCloseAutoFocus={closeFocus.onCloseAutoFocus}
          onEscapeKeyDown={leaveUsedEscape(onEscapeKeyDown)}
          {...props}
          {...escapeSeat.mark}
        >
          <OverlayOpenerMemory into={closeFocus.opener} />
          <DialogPrimitive.Close asChild>
            <OverlayEscape seat={escapeSeat.id} onEscapeKeyDown={onEscapeKeyDown} />
          </DialogPrimitive.Close>
          {/*
           * The card clips instead of scrolling so the close control stays
           * anchored; the consumer owns its scroll region (the tab panel).
           * The `sm` height is FIXED (never flex-initial): content and data
           * arrival must not resize the frame.
           * Below `sm` the width is `w-screen`, not `w-full`: the root's
           * `scrollbar-gutter: stable` shrinks the fixed-position containing
           * block by the gutter, while vw units ignore it — so only the vw
           * spelling keeps the full-screen face truly viewport-wide under
           * classic scrollbars.
           * The testid is the card's own: a picture of the card alone is
           * taken of this element, never of the frame around it.
           */}
          <div
            data-testid="dialog-wide-card"
            className={cn(
              "pointer-events-auto relative flex min-h-0 w-screen flex-1 flex-col overflow-hidden bg-surface text-fg",
              "sm:h-(--spacing-settings-modal) sm:max-h-full sm:w-full sm:max-w-4xl sm:flex-none sm:rounded-card sm:border sm:border-border",
              className,
            )}
          >
            {children}
            <DialogCloseButton />
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    );
  }
  return (
    <DialogPrimitive.Portal>
      {/* Scheme-following scrim: bg token at 60% — no raw color. */}
      <DialogPrimitive.Overlay className={cn(LAYER.scrim, "fixed inset-0 bg-bg/60")} />
      <DialogPrimitive.Content
        // Radix hides outside content with aria-hidden; the explicit
        // aria-modal keeps the contract visible to AT and tests (§12).
        aria-modal="true"
        // The layer comes LAST: tailwind-merge keeps the later z utility, so
        // a consumer's `className` cannot move the face off its layer (D-240).
        className={cn(
          "-translate-x-1/2 -translate-y-1/2 fixed top-1/2 left-1/2 max-h-svh w-full max-w-lg overflow-y-auto rounded-card border border-border bg-surface p-6 text-fg",
          className,
          LAYER.layer,
        )}
        onOpenAutoFocus={openAutoFocus}
        ref={closeFocus.face}
        onCloseAutoFocus={closeFocus.onCloseAutoFocus}
        onEscapeKeyDown={leaveUsedEscape(onEscapeKeyDown)}
        {...props}
        {...escapeSeat.mark}
      >
        <OverlayOpenerMemory into={closeFocus.opener} />
        <DialogPrimitive.Close asChild>
          <OverlayEscape seat={escapeSeat.id} onEscapeKeyDown={onEscapeKeyDown} />
        </DialogPrimitive.Close>
        {children}
        <DialogCloseButton />
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogHeader({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("mb-3 flex flex-col gap-1", className)} {...props} />;
}

/**
 * The title reserves the close control's room on its own right: `pr-28`
 * (112px) covers the widest localized Close button (~93px) plus its
 * 12px seat plus 8px, measured from the card's edge, so the title never runs
 * under the control whether it sits in `DialogHeader` inside the default
 * card's `p-6` or directly in a consumer's own band (the settings shell, the
 * import rail's picker). The reservation lives on the title because the
 * description and everything after it begin below the control; a consumer
 * whose title is `sr-only` (the job switcher) gives its first visible row the
 * same 112px.
 */
export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      className={cn("m-0 pr-28 font-semibold text-fg text-title", className)}
      {...props}
    />
  );
}

export function DialogDescription({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      className={cn("m-0 text-body text-fg-muted", className)}
      {...props}
    />
  );
}

export function DialogFooter({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("mt-6 flex flex-wrap justify-end gap-2", className)} {...props} />;
}
