import { cn } from "./cn";

export type MeterProps = {
  /** 0..100 — out-of-range values clamp (the meter never over/underflows). */
  value: number;
  /** Accessible name; omit when a visible caption labels the meter. */
  label?: string;
  className?: string;
};

/**
 * Wire fill bar. The numeric value crosses into CSS through the
 * custom-property bridge (`--meter-value`) — the one permanently allowed
 * inline-style form (design:check rule 3) — and the width is consumed with
 * the `w-(--meter-value)` var shorthand, so no arbitrary value is written.
 */
export function Meter({ value, label, className }: MeterProps) {
  const clamped = Math.min(100, Math.max(0, value));
  return (
    // biome-ignore lint/a11y/useSemanticElements: native <meter> cannot be token-styled cross-browser (UA pseudo-elements); the spec pins the role="meter" + aria-valuenow contract instead.
    <div
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      aria-label={label}
      className={cn("h-2 w-full overflow-hidden rounded-full bg-ink-tint", className)}
    >
      <div
        className="h-full w-(--meter-value) bg-wire transition-all motion-reduce:transition-none"
        style={{ "--meter-value": `${clamped}%` }}
      />
    </div>
  );
}
