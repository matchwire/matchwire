import type { ReactNode } from "react";
import { cn } from "./cn";

export type StatCardProps = {
  label: ReactNode;
  /** Large 26px value, always in a neutral color. */
  value: ReactNode;
  /** Denominator / period footnote — faint (§8). */
  sub?: ReactNode;
  className?: string;
  /** Compact read-only preview used by the onboarding mock sample. */
  compact?: boolean;
};

export function StatCard({ label, value, sub, className, compact = false }: StatCardProps) {
  return (
    <div
      className={cn(
        compact
          ? "rounded-tile border border-border-soft bg-surface px-2 py-1.5"
          : "flex min-w-0 flex-col gap-0.5 rounded-preview border border-border-soft bg-surface px-3.5 py-3",
        className,
      )}
    >
      <div className={compact ? "text-fg-muted text-legend" : "truncate text-fg-faint text-sub"}>
        {label}
      </div>
      <div
        className={
          compact
            ? "font-semibold text-body text-fg"
            : "font-bold text-fg text-stat leading-stat tabular-nums"
        }
      >
        {value}
      </div>
      {sub !== undefined ? (
        <div className={compact ? "text-fg-faint text-legend" : "text-fg-muted text-sub"}>
          {sub}
        </div>
      ) : null}
    </div>
  );
}
