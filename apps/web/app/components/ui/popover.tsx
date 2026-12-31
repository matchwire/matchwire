import { Popover as PopoverPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "./cn";
import { LAYER } from "./layers";
import { leaveUsedEscape } from "./overlay-escape";

/**
 * Retokened Radix Popover — the non-modal anchored surface that can carry a
 * small form (a reason picker, a filter) or one sentence of explanation
 * (`ExplainChip`), unlike DropdownMenu (action lists). Radix owns Escape/outside-click dismissal
 * and focus return to the trigger, and the layered-Escape stack: inside a
 * SlideOver, Escape closes the popover first and the panel second. An
 * Escape used inside — by the input method, in a reason field — is not a
 * close (`overlay-escape.ts`). No entry animation keeps motion minimal.
 */

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverClose = PopoverPrimitive.Close;

export function PopoverContent({
  className,
  sideOffset = 6,
  onEscapeKeyDown,
  ...props
}: ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        sideOffset={sideOffset}
        className={cn(
          "rounded-input border border-border bg-surface p-3 text-fg",
          className,
          LAYER.layer,
        )}
        onEscapeKeyDown={leaveUsedEscape(onEscapeKeyDown)}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
