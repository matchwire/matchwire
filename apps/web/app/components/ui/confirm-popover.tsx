import { type ReactElement, type ReactNode, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./button";
import { cn } from "./cn";
import { focusIsStillOwed, watchTheReturn } from "./overlay-close-focus";
import { overlayOpenAutoFocus } from "./overlay-open-focus";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "./popover";
import { dropThePressRepeatsOn } from "./press-repeats";

/**
 * Two-step confirmation on an anchored overlay — the Popover composition of
 * Confirm's grammar, for hosts where the armed face cannot take inline room
 * (a card row must not move by one pixel when the confirmation opens; the
 * portal face guarantees that). Use inline `Confirm` where the surface has
 * the room; the §8 registry words the split. The consumer's children carry
 * the second-stage form and the confirming control (which owns the action
 * AND its color — this file carries no amber); the cancel button is a
 * PopoverClose. Escape, outside click, and focus return to the trigger are
 * Radix's, including the layered order inside a SlideOver: Escape closes
 * this face first, the panel second. The trigger is injected `type="button"`
 * so a surrounding Form's implicit Enter submission can never skip the
 * confirmation. The face is a `role="dialog"`, and a dialog needs a name:
 * `label` is required and names it after the trigger's own words (the
 * consumer's children are a form without a heading to point
 * `aria-labelledby` at). The trigger it returns focus to is watched
 * (`watchTheReturn`): gone with the answer, it hands focus to its frame.
 * The press that closed the face is spent: an Enter still held does not
 * press the trigger the focus came back to and open the face again.
 */
export type ConfirmPopoverProps = {
  /** Idle face — a single element; the Trigger injects onClick + type="button". */
  trigger: ReactElement;
  /** The dialog's accessible name — the trigger's words (Pass, Delete). */
  label: string;
  /** Second-stage form + confirm controls; a confirming host closes via `onOpenChange`. */
  children: ReactNode;
  /** Defaults to common:action.cancel. */
  cancelLabel?: string;
  /** Face border: danger = §4 destructive confirmation (border-error-text). */
  variant?: "row" | "danger";
  /** Controlled open (e.g. to close the face before submitting). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
};

export function ConfirmPopover({
  trigger,
  label,
  children,
  cancelLabel,
  variant = "row",
  open,
  onOpenChange,
  className,
}: ConfirmPopoverProps) {
  const { t } = useTranslation("common");
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        onOpenChange?.(nextOpen);
        if (!nextOpen) {
          dropThePressRepeatsOn(document);
          // Controlled hosts commit their close after this callback. Queueing
          // the return keeps the live trigger focused after that render.
          setTimeout(() => triggerRef.current?.focus(), 0);
        }
      }}
    >
      {/* Belt and braces with Radix's own button default: the explicit
          type="button" survives asChild onto a bare <button> child. */}
      <PopoverTrigger ref={triggerRef} asChild type="button">
        {trigger}
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        data-confirm-popover="true"
        // Cancel is the least harmful control, so it takes the opening focus
        // — one tick after the face is painted (§12, D-245).
        onOpenAutoFocus={overlayOpenAutoFocus(undefined, () => cancelRef.current)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // A host that closed the face itself never passed `onOpenChange`.
          dropThePressRepeatsOn(document);
          const returned = triggerRef.current;
          if (returned === null) return;
          returned.focus();
          const pathname = window.location.pathname;
          if (document.activeElement === returned) watchTheReturn(pathname);
          // Already closed for its own send: the focus it could not take is
          // still owed to it, or to where it stood.
          else if (returned.matches(":disabled") && focusIsStillOwed(returned)) {
            watchTheReturn(pathname, returned);
          }
        }}
        className={cn(
          // Form width over the PopoverContent vocabulary; tall reason forms
          // scroll inside the face instead of outgrowing the viewport — the
          // bounds come from Radix's own available-space variables (no
          // arbitrary values), which also honor mobile collision handling.
          "flex w-80 max-w-(--radix-popover-content-available-width) flex-col gap-2 overflow-y-auto",
          "max-h-(--radix-popover-content-available-height)",
          variant === "danger" && "border-error-text",
          className,
        )}
      >
        {children}
        <PopoverClose asChild>
          <Button
            ref={cancelRef}
            variant="ghost"
            className="self-start"
            data-confirm-popover-cancel="true"
          >
            {cancelLabel ?? t("action.cancel")}
          </Button>
        </PopoverClose>
      </PopoverContent>
    </Popover>
  );
}
