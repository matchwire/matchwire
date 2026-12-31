import { Tabs as TabsPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { Link } from "react-router";
import { cn, FOCUS_RING } from "./cn";

/**
 * Retokened Radix Tabs with built-in roving tabindex and ARIA behavior.
 * Controlled mode supports URL-driven candidacy state. The accepted mock uses
 * one quiet underline rail across list lenses. Counts wear `fg-muted`: the
 * trigger draws `*-tint` under hover and selection (the rail variant), and
 * auxiliary text on a tinted ground is never `fg-faint` (README §4, D-200).
 *
 * `variant="rail"` is the settings-modal navigation: below `sm` it
 * keeps the horizontal underline strip (scrollable), from `sm` it becomes a
 * left rail on `surface-2` whose selected item is the shell primary-nav
 * `wire-tint` pill. The responsive dual face lives in the variant so the one
 * element serves both breakpoints.
 */

/**
 * The root, with manual activation as the default (D-252): moving focus
 * along the rail — arrow keys, Tab, a screen reader's cursor following focus
 * — never selects; Enter, Space or a click does. Radix's `automatic` default
 * selected on focus, so a VoiceOver walk across the rail switched tabs (and,
 * on the URL-driven rails, re-ran the loader) on every step. A consumer that
 * wants the automatic grammar passes `activationMode="automatic"`.
 */
export function Tabs({
  activationMode = "manual",
  ...props
}: ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root activationMode={activationMode} {...props} />;
}

type TabsVariant = "underline" | "rail";

/**
 * The underline tab rail's shared visual grammar: one source for
 * the list frame, the trigger metrics (13.5px type, the shared paddings, the
 * 2px underline), and the active face (`wire` underline + semibold). `TabsTrigger` (Radix
 * `data-state`) and the MPA `JobTabsHead` links (which stamp the same
 * `data-state` beside `aria-current`) both reference these constants, so the
 * two rails cannot drift apart visually. The trigger is its own finger
 * target (D-207): `.coarse-hit-target` grows every rail's triggers to 44
 * CSS px on a coarse pointer, the underline riding the taller box's bottom
 * edge, and leaves the fine-pointer metrics untouched.
 */
export const UNDERLINE_TAB_LIST_CLASSES = "flex flex-wrap gap-1 border-border-soft border-b";

export const UNDERLINE_TAB_TRIGGER_CLASSES =
  "-mb-px coarse-hit-target inline-flex cursor-pointer items-center gap-1.5 border-0 border-transparent border-b-2 bg-transparent px-3.5 py-1.5 text-fg-muted text-meta";

export const UNDERLINE_TAB_ACTIVE_CLASSES =
  "data-[state=active]:border-wire data-[state=active]:font-semibold data-[state=active]:text-wire-text";

const LIST_VARIANT_CLASSES: Record<TabsVariant, string> = {
  underline: UNDERLINE_TAB_LIST_CLASSES,
  rail: cn(
    "flex gap-1 overflow-x-auto border-border-soft border-b px-3",
    "sm:w-50 sm:flex-col sm:gap-0.5 sm:overflow-visible sm:border-b-0 sm:bg-surface-2 sm:p-3",
  ),
};

const TRIGGER_VARIANT_CLASSES: Record<TabsVariant, string> = {
  underline: "",
  rail: cn(
    "shrink-0 whitespace-nowrap",
    "sm:mb-0 sm:w-full sm:justify-start sm:rounded-full sm:border-b-0 sm:px-3.5 sm:hover:bg-ink-tint",
    "sm:data-[state=active]:bg-wire-tint",
  ),
};

export type TabsListProps = ComponentProps<typeof TabsPrimitive.List> & {
  variant?: TabsVariant;
};

export function TabsList({ className, variant = "underline", ...props }: TabsListProps) {
  return <TabsPrimitive.List className={cn(LIST_VARIANT_CLASSES[variant], className)} {...props} />;
}

export type TabsTriggerProps = ComponentProps<typeof TabsPrimitive.Trigger> & {
  /** Optional neutral, muted tab count (README §4, D-200). */
  count?: number;
  variant?: TabsVariant;
};

export function TabsTrigger({
  className,
  count,
  children,
  variant = "underline",
  ...props
}: TabsTriggerProps) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        UNDERLINE_TAB_TRIGGER_CLASSES,
        UNDERLINE_TAB_ACTIVE_CLASSES,
        TRIGGER_VARIANT_CLASSES[variant],
        FOCUS_RING,
        className,
      )}
      {...props}
    >
      {children}
      {count !== undefined ? <span className="text-fg-muted">{count}</span> : null}
    </TabsPrimitive.Trigger>
  );
}

export function TabsContent({ className, ...props }: ComponentProps<typeof TabsPrimitive.Content>) {
  return <TabsPrimitive.Content className={cn("mt-4", FOCUS_RING, className)} {...props} />;
}

/**
 * The link grammar for a rail whose tabs are navigations — the `JobTabsHead`
 * shape (README §8) as a primitive, for a route whose `?tab=` lenses redraw
 * the page below rather than a `TabsContent` panel. Radix stamps
 * `aria-controls` on every trigger, so a `Tabs` that mounts no panel points
 * assistive technology at ids that never render (axe
 * `aria-valid-attr-value`); here the rail is a `<nav aria-label>` of `Link`s
 * and the current one says `aria-current="page"`. Tab moves between the
 * links as between any links (no roving tabindex). The links stamp the same
 * `data-state` and reference the same `UNDERLINE_TAB_*` constants as
 * `TabsTrigger`, so the two rails cannot drift apart visually.
 */
export type LinkTabsProps = Omit<ComponentProps<"nav">, "aria-label"> & {
  /** The rail's name — required, like a tablist's. */
  "aria-label": string;
};

export function LinkTabs({ className, ...props }: LinkTabsProps) {
  return <nav className={cn(UNDERLINE_TAB_LIST_CLASSES, className)} {...props} />;
}

export type LinkTabProps = Omit<ComponentProps<typeof Link>, "aria-current"> & {
  current: boolean;
  /** Optional neutral, faint tab count. */
  count?: number;
};

export function LinkTab({ current, count, className, children, ...props }: LinkTabProps) {
  return (
    <Link
      aria-current={current ? "page" : undefined}
      data-state={current ? "active" : "inactive"}
      className={cn(
        UNDERLINE_TAB_TRIGGER_CLASSES,
        UNDERLINE_TAB_ACTIVE_CLASSES,
        "no-underline hover:text-fg",
        FOCUS_RING,
        className,
      )}
      {...props}
    >
      {children}
      {count !== undefined ? <span className="text-fg-faint">{count}</span> : null}
    </Link>
  );
}
