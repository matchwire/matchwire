import { type ComponentProps, type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import { cn, FOCUS_RING } from "./cn";
import { useHydrated } from "./use-hydrated";

/** Shared native-toggle skin (§5: color is wire, focus stays visible). */
const TOGGLE_CLASSES = cn("size-4 shrink-0 accent-wire-solid", FOCUS_RING);
/**
 * The label is the finger's target (D-207): the browser forwards a tap
 * anywhere in it to the 16×16 input, and `.coarse-hit-target` grows it to
 * 44×44 CSS px on a coarse pointer while the input keeps its size.
 */
const TOGGLE_LABEL_CLASSES = "coarse-hit-target inline-flex items-center gap-2 text-body text-fg";
/**
 * The wordless label around a bare toggle (one named by `aria-label`), the
 * Switch's shape: `items-start justify-start` keeps the input where the
 * caller put it (its own `mt-1`) and lets the target grow right and down.
 */
const BARE_TOGGLE_TARGET_CLASSES =
  "coarse-hit-target inline-flex shrink-0 items-start justify-start";

export type CheckboxProps = Omit<ComponentProps<"input">, "type" | "children"> & {
  /** The visible label; omit only when an `aria-label` names the control. */
  children?: ReactNode;
  labelClassName?: string;
  /** Lands on the input; a bare toggle's wordless label derives `<value>-target` from it. */
  "data-testid"?: string;
};

export function Checkbox({
  className,
  labelClassName,
  children,
  "data-testid": testId,
  ...props
}: CheckboxProps) {
  const ready = useHydrated();
  const disabled = props.disabled || (!ready && !props.name && props.checked !== undefined);
  if (children === undefined) {
    return (
      <label
        className={BARE_TOGGLE_TARGET_CLASSES}
        data-testid={testId === undefined ? undefined : `${testId}-target`}
      >
        <input
          type="checkbox"
          className={cn(TOGGLE_CLASSES, className)}
          data-testid={testId}
          {...props}
          disabled={disabled}
        />
      </label>
    );
  }
  return (
    <label className={cn(TOGGLE_LABEL_CLASSES, labelClassName)}>
      <input
        type="checkbox"
        className={cn(TOGGLE_CLASSES, className)}
        data-testid={testId}
        {...props}
        disabled={disabled}
      />
      {children}
    </label>
  );
}

export type RadioProps = Omit<ComponentProps<"input">, "type" | "children"> & {
  children: ReactNode;
  labelClassName?: string;
};

export function Radio({ className, labelClassName, children, ...props }: RadioProps) {
  return (
    <label className={cn(TOGGLE_LABEL_CLASSES, labelClassName)}>
      <input type="radio" className={cn(TOGGLE_CLASSES, className)} {...props} />
      {children}
    </label>
  );
}

export type RadioGroupProps = {
  /** Group label, rendered as the fieldset legend. */
  label?: ReactNode;
  /** The visible Required word joins the legend as a separate word (D-215); never an input constraint. */
  required?: boolean;
  /** Neutral guidance under the choices. */
  hint?: ReactNode;
  /** The group's refusal: a `role="alert"` box the fieldset describes itself with. */
  error?: ReactNode;
  errorTestId?: string;
  className?: string;
  children: ReactNode;
};

/**
 * Groups `Radio` children (same `name`) under one accessible legend. Hint
 * and error reach the group through the fieldset's `aria-describedby`;
 * `aria-invalid` is not set, because the `group` role does not allow it
 * (D-215).
 */
export function RadioGroup({
  label,
  required,
  hint,
  error,
  errorTestId,
  className,
  children,
}: RadioGroupProps) {
  const { t } = useTranslation("common");
  const id = useId();
  const hasHint = hint !== undefined && hint !== null;
  const hasError = error !== undefined && error !== null;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hasHint ? hintId : null, hasError ? errorId : null]
    .filter((part) => part !== null)
    .join(" ");
  return (
    <fieldset
      aria-describedby={describedBy === "" ? undefined : describedBy}
      className={cn("flex flex-col gap-2 border-0 p-0", className)}
    >
      {label !== undefined ? (
        <legend className="mb-1 p-0 text-meta text-fg-muted">
          {label}
          {required === true ? (
            <>
              {" "}
              <span className="text-legend text-fg-faint">{t("ui.required")}</span>
            </>
          ) : null}
        </legend>
      ) : null}
      {children}
      {hasHint ? (
        <span id={hintId} className="text-fg-faint text-sub">
          {hint}
        </span>
      ) : null}
      {hasError ? (
        <span
          id={errorId}
          role="alert"
          data-testid={errorTestId}
          className="text-error-text text-sub"
        >
          {error}
        </span>
      ) : null}
    </fieldset>
  );
}
