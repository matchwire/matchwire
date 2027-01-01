import type { ComponentProps } from "react";
import { cn, FOCUS_RING, HELD_FACE } from "./cn";
import { useFieldControl } from "./field";
import { useHeldField } from "./held-field";
import { useTypedBeforeReady } from "./typed-before-ready";
import { useHydrated } from "./use-hydrated";

/**
 * Shared text-control skin: radius-input, token border, §12 focus ring, and
 * the coarse-pointer hit box (D-211): a text field is a target the finger
 * aims at, so under `(pointer: coarse)` the element itself grows to 44 —
 * `min-height` wins over the `h-control` height, the text stays vertically
 * centred — while a fine pointer keeps the control height untouched.
 */
export const CONTROL_CLASSES = cn(
  "coarse-hit-target block w-full rounded-input border bg-surface px-2.5 py-control-y text-body text-fg",
  "placeholder:text-fg-faint disabled:cursor-not-allowed disabled:opacity-50",
  FOCUS_RING,
);

const COMPACT_CONTROL_CLASSES = cn(
  "coarse-hit-target block w-full rounded-input border bg-surface px-2.5 py-control-y text-fg text-meta",
  "placeholder:text-fg-faint disabled:cursor-not-allowed disabled:opacity-50",
  FOCUS_RING,
);

export function controlBorder(invalid: boolean | undefined): string {
  return invalid ? "border-error-text" : "border-border";
}

/**
 * The invalid flag and the description a control wears inside a `Field`
 * (D-215): the caller's explicit `invalid` / `aria-describedby` win, the
 * enclosing `Field`'s context fills what the caller left unsaid, and outside
 * a `Field` nothing is added.
 */
export function useFieldWiring(
  invalid: boolean | undefined,
  describedBy: string | undefined,
): { invalid: boolean | undefined; describedBy: string | undefined } {
  const field = useFieldControl();
  return {
    invalid: invalid ?? field?.invalid,
    describedBy: describedBy ?? field?.describedBy,
  };
}

export type InputProps = ComponentProps<"input"> & {
  invalid?: boolean;
  variant?: "field" | "compact";
};

export function Input({
  className,
  invalid: invalidProp,
  variant = "field",
  "aria-describedby": describedByProp,
  disabled,
  readOnly,
  onFocus,
  onBlur,
  onKeyDown,
  onMouseDown,
  ref: callerRef,
  ...props
}: InputProps) {
  const { invalid, describedBy } = useFieldWiring(invalidProp, describedByProp);
  const heldField = useHeldField<HTMLInputElement>(disabled, {
    onFocus,
    onBlur,
    onKeyDown,
    onMouseDown,
  });
  const ref = useTypedBeforeReady(callerRef, props);
  return (
    <input
      ref={ref}
      readOnly={heldField.held ? true : readOnly}
      aria-invalid={invalid === true ? true : undefined}
      aria-describedby={describedBy}
      className={cn(
        // h-control (shared with Select) keeps mixed input/select rows flush
        // by construction. It equals the natural box under the app's 1.7
        // line-height; portaled surfaces (body line-height 1.5) are pinned to
        // the same height deliberately.
        variant === "compact" ? COMPACT_CONTROL_CLASSES : CONTROL_CLASSES,
        "h-control",
        controlBorder(invalid),
        HELD_FACE,
        className,
      )}
      {...props}
      {...heldField.props}
    />
  );
}

export type TextareaProps = ComponentProps<"textarea"> & { invalid?: boolean };

export function Textarea({
  className,
  invalid: invalidProp,
  "aria-describedby": describedByProp,
  ref: callerRef,
  ...props
}: TextareaProps) {
  const { invalid, describedBy } = useFieldWiring(invalidProp, describedByProp);
  const ref = useTypedBeforeReady(callerRef, props);
  const ready = useHydrated();
  // React restores the initial text before any effect can read an early edit.
  const protect = !ready && !props.name && props.value !== undefined && props.value !== "";
  return (
    <textarea
      ref={ref}
      aria-invalid={invalid === true ? true : undefined}
      aria-describedby={describedBy}
      className={cn(CONTROL_CLASSES, "min-h-24", controlBorder(invalid), className)}
      {...props}
      readOnly={protect || props.readOnly}
    />
  );
}
