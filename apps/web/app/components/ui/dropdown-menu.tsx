import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import { type ComponentProps, type RefObject, useEffect, useRef } from "react";
import { cn } from "./cn";
import { LAYER } from "./layers";

/**
 * Retokened Radix DropdownMenu for staff and candidate user menus. It is not a
 * primary-navigation pattern: navigation stays visible in the header and
 * secondary band because hover menus degrade on mobile. Radix owns keyboard,
 * Escape, and focus-return behavior. No entry animation keeps motion minimal.
 * The content never grows past the room Radix measured between the trigger
 * and the viewport edge: a taller menu scrolls inside itself, because the
 * page behind an open menu does not scroll and the last item would otherwise
 * be out of reach on a short screen. The same room is the cap on its width:
 * the menu is as wide as its longest line until that line would pass the
 * edge of that room, and from there a value a person typed folds inside it —
 * the element that draws one wears `wrap-anywhere` itself. The item itself is
 * the coarse hit box. The press that opened the menu is spent: Radix lands
 * on the first item, and a held Enter or Space would choose it, so until a
 * fresh press arrives the repeats of those two keys stop at the content. The
 * menu keeps this copy of the rule the other faces take from
 * `press-repeats.ts`: the entrances draw a menu (language, theme), and that
 * module would ride every page a person sees before signing in.
 */

export const DropdownMenu = DropdownMenuPrimitive.Root;
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

/** The open menus a fresh Enter or Space has reached; a content node lives for one opening. */
const pressedSinceOpen = new WeakSet<Element>();

export function DropdownMenuContent({
  className,
  sideOffset = 6,
  align = "end",
  onKeyDownCapture,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        sideOffset={sideOffset}
        align={align}
        className={cn(
          "max-h-(--radix-dropdown-menu-content-available-height) max-w-(--radix-dropdown-menu-content-available-width) min-w-56 overflow-y-auto rounded-input border border-border bg-surface p-1 text-fg",
          className,
          LAYER.layer,
        )}
        onKeyDownCapture={(event) => {
          onKeyDownCapture?.(event);
          if (event.key !== "Enter" && event.key !== " ") return;
          if (!event.repeat) pressedSinceOpen.add(event.currentTarget);
          else if (!pressedSinceOpen.has(event.currentTarget)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export function DropdownMenuItem({
  className,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Item>) {
  return (
    <DropdownMenuPrimitive.Item
      className={cn(
        "coarse-hit-target flex cursor-pointer select-none items-center gap-2 rounded-input px-3 py-1.5 text-fg text-meta outline-none",
        "data-[highlighted]:bg-ink-tint data-[disabled]:cursor-default data-[disabled]:text-fg-faint",
        className,
      )}
      {...props}
    />
  );
}

/**
 * A menu item that carries NO decoration of its own: the one child (a
 * `Button`) keeps its variant, size and focus ring and gains the item's
 * grammar — registration in the menu's Collection and roving focus (arrow
 * keys, Home/End, typeahead, the roving `tabIndex`), `role="menuitem"`, and
 * Enter/Space → `click()` → `onSelect`, the same `onSelect` a mouse click
 * reaches. For the confirm and the back of a two-step confirm that lives
 * inside a menu (note, confirm, back): a bare `Button` there sits outside the
 * roving focus, so no key reaches it. Not `DropdownMenuItem asChild`: the
 * Slot joins the item's classes and the child's by string concatenation
 * (`cn` runs only inside a part), so `text-fg` against `text-error-text` and
 * `outline-none` against the focus ring would be settled by stylesheet order.
 * Put no second focusable element inside the child: Radix handles the arrow
 * keys only when the event's target is the item itself.
 */
export function DropdownMenuItemSlot(
  props: Omit<ComponentProps<typeof DropdownMenuPrimitive.Item>, "asChild">,
) {
  return <DropdownMenuPrimitive.Item asChild {...props} />;
}

/**
 * Focus the back (Cancel) of an in-menu two-step the moment its face opens —
 * `Confirm`'s armed hand: never an initial focus on the danger verb. On the
 * false → true transition only, so a re-render of the open face never steals
 * focus back from the confirm the arrow keys reached. Radix's FocusScope
 * moves focus to the menu when the selected verb unmounts and nothing holds
 * focus; this runs in the same commit, so the end is Cancel either way.
 */
export function useMenuConfirmFocus(
  confirming: boolean,
  cancelRef: RefObject<HTMLButtonElement | null>,
): void {
  const prevConfirmingRef = useRef(confirming);
  useEffect(() => {
    const prev = prevConfirmingRef.current;
    prevConfirmingRef.current = confirming;
    if (!prev && confirming) cancelRef.current?.focus();
  }, [confirming, cancelRef]);
}

export function DropdownMenuLabel({
  className,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      className={cn("px-3 py-1.5 text-fg-faint text-sub", className)}
      {...props}
    />
  );
}

export function DropdownMenuSeparator({
  className,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      className={cn("my-1 h-px bg-border-soft", className)}
      {...props}
    />
  );
}
