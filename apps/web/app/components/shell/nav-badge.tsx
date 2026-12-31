import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { navBadgeLabel } from "../navigation-labels";
import { cn } from "../ui/cn";

export type NavBadgeProps = Omit<ComponentProps<"span">, "children"> & {
  /** Outstanding count; undefined or non-positive values render nothing. */
  count?: number;
};

/**
 * Outstanding-count badge for navigation. It uses only neutral `ink-tint` and
 * `fg-muted`; status colors are reserved for content with semantic state. The
 * tint sits on a selected item's `wire-tint`, where `fg-faint` falls under
 * 4.5:1 (design README §4), so one tone serves every item.
 * Visible copy caps at 99+ and is hidden from assistive technology; the exact
 * count rides an sr-only sentence so the enclosing link's name reads as the
 * item's label followed by the count, once. The badge is a plain span with no
 * role and no live region: a count change is never announced on its own —
 * the completion of the action that changed it is said by the Toast or the
 * send announcer, and the count waits in the link's name (D-250).
 */
export function NavBadge({ count, className, ...props }: NavBadgeProps) {
  const { t } = useTranslation("shell");
  if (count === undefined || count <= 0) return null;
  return (
    <span
      className={cn(
        "inline-flex min-w-5 items-center justify-center rounded-full bg-ink-tint px-1.5 py-0.5 text-fg-muted text-legend",
        className,
      )}
      {...props}
    >
      <span aria-hidden="true">{count > 99 ? "99+" : count}</span>{" "}
      <span className="sr-only">{navBadgeLabel(t, count)}</span>
    </span>
  );
}
