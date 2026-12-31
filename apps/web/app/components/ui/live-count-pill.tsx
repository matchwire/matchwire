import type { ReactNode } from "react";
import { cn } from "./cn";
import { LAYER } from "./layers";

export type LiveCountPillProps = {
  /** Live count, always rendered with neutral rather than semantic color. */
  count: number;
  /** Hide while keeping the live region mounted (announcements need it). */
  visible?: boolean;
  className?: string;
  /** Caller-owned unit copy, such as "people match". */
  children: ReactNode;
};

/** Floating live count shown while conditions are edited. */
export function LiveCountPill({ count, visible = true, className, children }: LiveCountPillProps) {
  return (
    <div
      aria-live="polite"
      className={cn(
        "-translate-x-1/2 pointer-events-none fixed bottom-6 left-1/2",
        className,
        LAYER.float,
      )}
    >
      {visible ? (
        <span className="inline-flex items-baseline gap-1 rounded-full border border-border bg-surface px-4 py-1.5 text-fg-muted text-meta">
          <strong className="font-semibold text-fg">{count}</strong>
          {children}
        </span>
      ) : null}
    </div>
  );
}
