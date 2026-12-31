import type { ReactNode } from "react";
import { cn } from "./cn";

export type EmptyStateProps = {
  title: ReactNode;
  description?: ReactNode;
  /**
   * Optional decorative glyph above the title. Rendered `aria-hidden` — it
   * carries no meaning of its own (the copy stays the canon), so keep it to
   * token-drawn shapes. Opt-in: faces without one render unchanged.
   */
  visual?: ReactNode;
  /**
   * Next action, usually a Button or link — required so every empty face
   * decides its next move explicitly. Passing `null` declares
   * "no action on purpose" and needs an `empty-action-none: <reason>`
   * comment nearby (design:check rule 9).
   */
  action: ReactNode | null;
  /**
   * Draws the dashed frame. Pass `false` when the face sits inside a card or
   * a dialog, whose own edge already frames it.
   */
  frame?: boolean;
  className?: string;
  "data-testid"?: string;
};

/** Explains an empty or unset state and offers a next action. */
export function EmptyState({
  title,
  description,
  visual,
  action,
  frame = true,
  className,
  "data-testid": testId,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-2 px-6 py-10 text-center",
        frame && "rounded-card border border-border-soft border-dashed",
        className,
      )}
      data-testid={testId}
    >
      {visual !== undefined ? (
        <div aria-hidden="true" className="mb-1">
          {visual}
        </div>
      ) : null}
      <p className="m-0 font-semibold text-fg text-title">{title}</p>
      {description !== undefined ? (
        <p className="m-0 max-w-md text-body text-fg-muted">{description}</p>
      ) : null}
      {action != null ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
