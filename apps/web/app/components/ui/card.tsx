import type { ComponentProps } from "react";
import { cn } from "./cn";

export type CardProps = ComponentProps<"div"> & {
  /** Standard padding: medium 20px, large 24px. */
  padding?: "md" | "lg";
};

/** Card surface matching the accepted mock: soft border and light-theme shadow. */
export function Card({ padding = "md", className, ...props }: CardProps) {
  return (
    <div
      className={cn(
        "rounded-card border border-border-soft bg-surface shadow-card",
        padding === "lg" ? "p-6" : "p-5",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div className={cn("mb-2.5 flex items-baseline justify-between gap-2", className)} {...props} />
  );
}

export type CardTitleProps = ComponentProps<"h2"> & {
  /**
   * The heading level. A card directly under the page's h1 (`PageHeader`,
   * `JobTabsHead`) is a section, so `h2` is the default; a card nested
   * under a deeper heading passes the next level down, and an entrance card
   * — the only heading on its face — passes `h1`. The level carries no
   * styling: every step renders the §10 card-title size.
   */
  as?: "h1" | "h2" | "h3" | "h4";
};

/** §10 card-title step (16.5px). */
export function CardTitle({ as: Heading = "h2", className, ...props }: CardTitleProps) {
  // An entrance card's h1 is the face's landing after a submission that
  // changed the page (`landing-focus.tsx`): script-focusable, no ring.
  const landing = Heading === "h1" ? { tabIndex: -1, className: "outline-none" } : null;
  return (
    <Heading
      tabIndex={landing?.tabIndex}
      className={cn("m-0 font-bold text-fg text-title", landing?.className, className)}
      {...props}
    />
  );
}

/** Supporting meta line (counts, dates) — faint by §6/§10. */
export function CardMeta({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("text-fg-faint text-sub", className)} {...props} />;
}
