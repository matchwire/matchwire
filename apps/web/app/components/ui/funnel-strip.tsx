import { cn, FOCUS_RING } from "./cn";

export type FunnelStage = {
  key: string;
  label: string;
  count: number;
  sub?: string;
  /** Marks the sole stage allowed to display the amber decision dot. */
  decision?: boolean;
  /** Optional E2E test ID for the stage container. */
  testId?: string;
  /** Optional E2E test ID whose text content is guaranteed to be numeric. */
  countTestId?: string;
};

export type FunnelStripProps = {
  /** Five-stage aggregate from application through hire decision. */
  stages: readonly FunnelStage[];
  /** Stage link target; omit for a read-only strip. */
  hrefFor?: (key: string) => string;
  className?: string;
};

/**
 * The §9-① decision dot — this file is design:check-allowlisted for amber;
 * exported so tests assert its presence/absence without writing the token.
 */
export const DECISION_DOT_CLASS = "bg-amber";

/**
 * Cross-stage selection funnel. Each stage has a label, count, and optional
 * detail. Labels and counts remain neutral; only the hire-decision stage pairs
 * text with an amber dot.
 */
export function FunnelStrip({ stages, hrefFor, className }: FunnelStripProps) {
  return (
    <ol
      className={cn(
        "m-0 flex list-none flex-wrap gap-px overflow-hidden rounded-card border border-border bg-border-soft p-0",
        className,
      )}
    >
      {stages.map((stage) => {
        const body = (
          <>
            <span className="flex items-center gap-1.5 text-fg-muted text-meta">
              {stage.decision === true ? (
                <span
                  aria-hidden="true"
                  className={cn("size-2 shrink-0 rounded-full", DECISION_DOT_CLASS)}
                />
              ) : null}
              {stage.label}
            </span>
            <span className="mt-1 block text-fg text-stat" data-testid={stage.countTestId}>
              {stage.count}
            </span>
            {stage.sub !== undefined ? (
              <span className="block text-fg-muted text-sub">{stage.sub}</span>
            ) : null}
          </>
        );
        return (
          <li key={stage.key} className="min-w-28 flex-1 bg-surface" data-testid={stage.testId}>
            {hrefFor !== undefined ? (
              <a
                href={hrefFor(stage.key)}
                className={cn(
                  "block h-full px-4 py-3 text-inherit no-underline hover:bg-ink-tint",
                  FOCUS_RING,
                )}
              >
                {body}
              </a>
            ) : (
              <span className="block h-full px-4 py-3">{body}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
