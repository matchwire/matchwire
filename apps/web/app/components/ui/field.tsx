import { createContext, type ReactNode, useContext, useId } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "./cn";

/**
 * What a `Field` tells the single control it wraps (D-215): the ids of the
 * hint and error boxes to describe itself with, and whether an error is
 * showing. `Input`/`Textarea`/`Select` read it and wire `aria-describedby`
 * and `aria-invalid` on their own; a caller's explicit prop wins. Outside a
 * `Field` the context is null and the controls change nothing.
 */
export type FieldControlContext = {
  describedBy: string | undefined;
  invalid: boolean;
};

const FieldContext = createContext<FieldControlContext | null>(null);

export function useFieldControl(): FieldControlContext | null {
  return useContext(FieldContext);
}

export type FieldProps = {
  label: ReactNode;
  /** Neutral guidance under the control. */
  hint?: ReactNode;
  /** §7: refusals surface as inline form errors (error-text), never a 500. */
  error?: ReactNode;
  /** Lands on the error box (the `role="alert"` element). */
  errorTestId?: string;
  required?: boolean;
  className?: string;
  /** A single form control (Input/Textarea/Select/…). */
  children: ReactNode;
};

/**
 * The §2 form shape in one place: label above the control, hint/error below.
 * The `<label>` wraps the label row and the control, which gives the name
 * association for free; hint and error sit OUTSIDE it with ids, so they reach
 * the control through `aria-describedby` instead of leaking into its name
 * (D-215). The error box is the field's one `role="alert"`; the required
 * marker is a separate word in the name (Job title Required). Grouped
 * controls (RadioGroup) bring their own fieldset instead.
 */
export function Field({
  label,
  hint,
  error,
  errorTestId,
  required,
  className,
  children,
}: FieldProps) {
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
    <div className={cn("block", className)}>
      {/* biome-ignore lint/a11y/noLabelWithoutControl: children IS the wrapped control by contract (a single Input/Textarea/Select) — the association is the point of this component. */}
      <label className="block">
        <span className="mb-1 flex items-baseline gap-1.5 text-meta text-fg-muted">
          {label}
          {required === true ? (
            <>
              {" "}
              <span className="text-legend text-fg-faint">{t("ui.required")}</span>
            </>
          ) : null}
        </span>
        <FieldContext.Provider
          value={{ describedBy: describedBy === "" ? undefined : describedBy, invalid: hasError }}
        >
          {children}
        </FieldContext.Provider>
      </label>
      {hasHint ? (
        <span id={hintId} className="mt-1 block text-sub text-fg-faint">
          {hint}
        </span>
      ) : null}
      {hasError ? (
        <span
          id={errorId}
          role="alert"
          data-testid={errorTestId}
          className="mt-1 block text-sub text-error-text"
        >
          {error}
        </span>
      ) : null}
    </div>
  );
}
