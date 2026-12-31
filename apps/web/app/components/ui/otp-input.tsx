import { type ComponentProps, useEffect, useRef } from "react";
import { cn, FOCUS_RING, HELD_FACE } from "./cn";
import { useHeldField } from "./held-field";
import { controlBorder } from "./input";

export const OTP_LENGTH = 6;

/**
 * The code a form sent from an `OtpInput` given `name`: every value under
 * that name, joined in order and trimmed — one digit apiece from script, and
 * whatever each box holds without it.
 */
export function joinedOtpCode(form: FormData, name: string): string {
  return form
    .getAll(name)
    .map((value) => (typeof value === "string" ? value : ""))
    .join("")
    .trim();
}

export interface OtpInputProps {
  /** Entered digits, at most six — the empty string is the blank state. */
  value: string;
  onChange: (value: string) => void;
  /** Accessible name for box `n` (1-based), e.g. verification code digit {n}. */
  boxLabel: (n: number) => string;
  disabled?: boolean;
  invalid?: boolean;
  /**
   * The form field name every box carries. Given, the six boxes submit their
   * digits in order under that one name, which is how a page without
   * JavaScript sends the code: the reader joins the values. Left out, the
   * boxes carry no name and the form reads the value from elsewhere.
   */
  name?: string;
  "data-testid"?: string;
}

/**
 * One box. The box that holds the focus when the code is sent keeps it,
 * drawn unavailable and read-only (`useHeldField`); the other five take the
 * native `disabled`.
 */
function OtpBox({
  disabled,
  onFocus,
  onBlur,
  onKeyDown,
  onMouseDown,
  onPaste,
  className,
  ...props
}: ComponentProps<"input">) {
  const heldField = useHeldField<HTMLInputElement>(disabled, {
    onFocus,
    onBlur,
    onKeyDown,
    onMouseDown,
  });
  return (
    <input
      readOnly={heldField.held}
      className={cn(className, HELD_FACE)}
      // A paste writes the code itself, past `readOnly`.
      onPaste={heldField.held ? (event) => event.preventDefault() : onPaste}
      {...props}
      {...heldField.props}
    />
  );
}

/**
 * Six one-digit boxes for a verification code (design §8 `OtpInput`,
 * D-024): typing auto-advances, Backspace on an empty box steps back, and a
 * paste anywhere distributes up to six digits. One value, six faces — the
 * component holds no state of its own, so the form reads a single string.
 * Under a coarse pointer each box grows only in height (`coarse-hit-height`,
 * D-230): six 44-wide cells overflow every entrance column under 390px, and
 * the value follows the string rather than the tapped box, so width buys no
 * accuracy — the ledger records the 36 width as the exception.
 */
export function OtpInput({
  value,
  onChange,
  boxLabel,
  disabled,
  invalid,
  name,
  "data-testid": testId,
}: OtpInputProps) {
  const boxes = useRef<(HTMLInputElement | null)[]>([]);
  // Fast sequential keystrokes (a rapid typist, an autofill) land before the
  // parent's state round-trips, so each box's render-time `value` closure can
  // be one digit stale — composing from it drops digits. This ref always
  // carries the latest composed value; the parent's own writes re-sync it.
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);

  // The value is a contiguous digit string: clearing a box removes its
  // digit, and an entry SPLICES in at its box (tail preserved, so correcting
  // a middle digit keeps the rest). A keystroke burst faster than a
  // re-render (a rapid typist, autofill, a test runner) lands whole in one
  // box's input event, so the handler must accept many digits at once;
  // maxLength=1 would silently drop everything after the first.
  const compose = (next: string) => {
    latest.current = next;
    onChange(next);
  };
  const setDigits = (index: number, raw: string) => {
    const digits = raw.replace(/\D/g, "");
    const chars = latest.current.split("");
    if (digits === "") {
      if (index < chars.length) chars.splice(index, 1);
      compose(chars.join("").slice(0, OTP_LENGTH));
      return;
    }
    const head = chars.slice(0, index).join("");
    const tailIndex = index + digits.length;
    const tail = chars.slice(tailIndex).join("");
    const spliced = head + digits + tail;
    const next = spliced.slice(0, OTP_LENGTH);
    compose(next);
    // Clamp to the active edge too: a digit typed into a far empty box lands
    // at the string end, and focus follows the string, not the click.
    boxes.current[Math.min(tailIndex, next.length, OTP_LENGTH - 1)]?.focus();
  };

  return (
    <span className="inline-flex gap-1.5" data-testid={testId}>
      {Array.from({ length: OTP_LENGTH }, (_, index) => (
        <OtpBox
          // biome-ignore lint/suspicious/noArrayIndexKey: the boxes are positional by definition.
          key={index}
          ref={(node) => {
            boxes.current[index] = node;
          }}
          type="text"
          name={name}
          inputMode="numeric"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          aria-label={boxLabel(index + 1)}
          aria-invalid={invalid === true ? true : undefined}
          disabled={disabled}
          value={value[index] ?? ""}
          className={cn(
            "coarse-hit-height block h-control w-9 rounded-input border bg-surface text-center text-body text-fg",
            "disabled:cursor-not-allowed disabled:opacity-50",
            FOCUS_RING,
            controlBorder(invalid),
          )}
          onChange={(event) => setDigits(index, event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            const shouldStepBack =
              event.key === "Backspace" && (value[index] ?? "") === "" && index > 0;
            if (shouldStepBack) {
              boxes.current[index - 1]?.focus();
            }
          }}
          onPaste={(event) => {
            const digits = (event.clipboardData.getData("text").match(/\d/g) ?? []).slice(
              0,
              OTP_LENGTH,
            );
            if (digits.length === 0) return;
            event.preventDefault();
            compose(digits.join(""));
            boxes.current[Math.min(digits.length, OTP_LENGTH - 1)]?.focus();
          }}
        />
      ))}
    </span>
  );
}
