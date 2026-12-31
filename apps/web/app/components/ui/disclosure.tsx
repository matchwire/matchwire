import { Collapsible as DisclosurePrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn, FOCUS_RING } from "./cn";
import { ChevronDownIcon } from "./icons";

/**
 * Inline expand/collapse over Radix Collapsible — the replacement for raw
 * `<details>` and hand-rolled `aria-expanded` toggles. The trigger wires
 * `aria-expanded` + `aria-controls` automatically and wears the unified
 * face: label + rotating chevron + focus ring, overridable via `className`
 * for pill-shaped consumers. Controlled `open` follows URL-derived state.
 * Content keeps native-details parity: children stay in the (SSR) DOM and
 * closed means display:none — pass an explicit `forceMount` to own
 * visibility entirely (a viewport rule that keeps content visible
 * regardless of the toggle).
 */

export const Disclosure = DisclosurePrimitive.Root;

export function DisclosureTrigger({
  className,
  children,
  asChild,
  ...props
}: ComponentProps<typeof DisclosurePrimitive.Trigger>) {
  // asChild yields the whole face to the consumer's own control (a Button, a
  // menu item) — the aria wiring still applies; the unified chevron does not.
  if (asChild === true) {
    return (
      <DisclosurePrimitive.Trigger asChild className={className} {...props}>
        {children}
      </DisclosurePrimitive.Trigger>
    );
  }
  return (
    <DisclosurePrimitive.Trigger
      className={cn(
        "group coarse-hit-target inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-fg text-meta",
        FOCUS_RING,
        className,
      )}
      {...props}
    >
      {children}
      <ChevronDownIcon className="shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
    </DisclosurePrimitive.Trigger>
  );
}

export function DisclosureContent({
  className,
  forceMount,
  ...props
}: ComponentProps<typeof DisclosurePrimitive.Content>) {
  // Radix leaves closed content children unrendered; forceMount + the
  // state-scoped hidden class restores `<details>` semantics instead —
  // children always in the DOM, display:none while closed. An EXPLICIT
  // forceMount opts out of the auto-hiding and owns visibility by class.
  return (
    <DisclosurePrimitive.Content
      forceMount
      className={cn(forceMount === undefined && "data-[state=closed]:hidden", className)}
      {...props}
    />
  );
}
