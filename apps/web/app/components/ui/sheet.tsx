import { Dialog as SheetPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { CloseButton } from "./close-button";
import { cn } from "./cn";
import { LAYER } from "./layers";
import { OverlayOpenerMemory, useOverlayCloseFocus } from "./overlay-close-focus";
import { leaveUsedEscape, OverlayEscape, useOverlayEscapeSeat } from "./overlay-escape";
import { type OverlayOpenFocusTarget, overlayOpenAutoFocus } from "./overlay-open-focus";

/**
 * Edge-anchored Radix Dialog variant for mobile navigation. Radix supplies the
 * focus trap, Escape and overlay close, and focus return. It shares Dialog's
 * overlay/content layering and omits entry animation to minimize motion.
 */

export const Sheet = SheetPrimitive.Root;
export const SheetTrigger = SheetPrimitive.Trigger;
export const SheetClose = SheetPrimitive.Close;

export type SheetContentProps = ComponentProps<typeof SheetPrimitive.Content> & {
  /** Edge to enter from; mobile navigation defaults to the trigger's right edge. */
  side?: "left" | "right";
  /** Names the opening focus; default = first non-link tabbable (`overlay-open-focus.ts`). */
  openFocusTarget?: OverlayOpenFocusTarget;
};

export function SheetContent({
  side = "right",
  className,
  children,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ref,
  onEscapeKeyDown,
  openFocusTarget,
  ...props
}: SheetContentProps) {
  // Closed, focus returns to what held it when the face appeared, unless the
  // consumer names a destination of its own (§12, D-361).
  const closeFocus = useOverlayCloseFocus(onCloseAutoFocus, ref);
  // Under a toast fired after the face opened, Escape is still the face's;
  // on either road, a key used inside the face is not a close
  // (`overlay-escape.ts`).
  const escapeSeat = useOverlayEscapeSeat();
  return (
    <SheetPrimitive.Portal>
      {/* Scheme-aware scrim using the background token at 60%, matching Dialog. */}
      <SheetPrimitive.Overlay className={cn(LAYER.scrim, "fixed inset-0 bg-bg/60")} />
      <SheetPrimitive.Content
        aria-modal="true"
        // The layer comes last so a consumer's `className` cannot override it.
        className={cn(
          "fixed inset-y-0 flex w-full max-w-sm flex-col overflow-y-auto border-border bg-surface p-6 text-fg",
          side === "right" ? "right-0 border-l" : "left-0 border-r",
          className,
          LAYER.layer,
        )}
        // The opening focus lands one tick after the face is painted (§12, D-245).
        onOpenAutoFocus={overlayOpenAutoFocus(onOpenAutoFocus, openFocusTarget)}
        ref={closeFocus.face}
        onCloseAutoFocus={closeFocus.onCloseAutoFocus}
        onEscapeKeyDown={leaveUsedEscape(onEscapeKeyDown)}
        {...props}
        {...escapeSeat.mark}
      >
        <OverlayOpenerMemory into={closeFocus.opener} />
        <SheetPrimitive.Close asChild>
          <OverlayEscape seat={escapeSeat.id} onEscapeKeyDown={onEscapeKeyDown} />
        </SheetPrimitive.Close>
        {children}
        {/* Dialog's close (D-237): × Close, 44×44 under a coarse pointer, same seat and anchor. */}
        <SheetPrimitive.Close asChild>
          <CloseButton
            data-testid="sheet-close"
            className="absolute top-3 right-3 text-fg-muted pointer-coarse:top-2 pointer-coarse:right-2"
          />
        </SheetPrimitive.Close>
      </SheetPrimitive.Content>
    </SheetPrimitive.Portal>
  );
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      // `pr-24` + the Sheet's own `p-6` = 120px from the edge, 8px beyond DialogTitle's 112 (D-237).
      className={cn("m-0 pr-24 font-semibold text-fg text-title", className)}
      {...props}
    />
  );
}

export function SheetDescription({
  className,
  ...props
}: ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      className={cn("m-0 text-fg-muted text-sub", className)}
      {...props}
    />
  );
}
