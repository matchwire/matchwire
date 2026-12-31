import type { ComponentProps } from "react";
import { cn } from "./cn";

/**
 * Neutral placeholder for data that has not arrived: an `ink-tint` block
 * that previews the surface's skeleton instead of announcing progress (a
 * Spinner is a confession of a blown budget — §8). Motion stays minimal —
 * the default pulse stops entirely under `prefers-reduced-motion` (§12).
 * Decorative by construction: hidden from AT; the hosting region carries
 * any loading semantics it needs.
 */
export function Skeleton({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block animate-pulse rounded-input bg-ink-tint motion-reduce:animate-none",
        className,
      )}
      {...props}
    />
  );
}
