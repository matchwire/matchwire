import { type ReactNode, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Banner } from "./banner";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "./cn";

export type FormErrorSummaryItem = {
  /** The field's visible name; omitted for a refusal no field owns. */
  label?: string;
  message: string;
  /** The `data-testid` of the field to jump to; omitted, the item is plain text. */
  targetTestId?: string;
};

type FormErrorSummaryBase = {
  /** Keep the array's identity stable per failure (memoize it): a new identity is a new arrival. */
  items?: ReadonlyArray<FormErrorSummaryItem>;
  testId?: string;
  className?: string;
};

export type FormErrorSummaryProps = FormErrorSummaryBase &
  (
    | { children?: undefined; answer?: undefined }
    | {
        /** A one-sentence refusal shown in the same box. */
        children: ReactNode;
        /**
         * The answer that carried the sentence (the fetcher's or the action's
         * data). Its identity is the arrival: a press answered again with the
         * same sentence is a new answer and takes focus; a re-render of the
         * same answer does not.
         */
        answer: object;
      }
  );

/**
 * The default for a box that carries only a sentence. One shared identity:
 * a fresh `[]` per render would be a new arrival every render and steal
 * focus from the person typing while a refusal stays on screen.
 */
const NO_ITEMS: ReadonlyArray<FormErrorSummaryItem> = [];

const FOCUSABLE_SELECTOR =
  'input:not([type="hidden"]), select, textarea, button, a[href], [tabindex]:not([tabindex="-1"])';

/** A composite target (a chip list, a picker) is entered at its first control. */
function focusTarget(targetTestId: string): void {
  const target = document.querySelector<HTMLElement>(`[data-testid="${targetTestId}"]`);
  if (target === null) return;
  const control = target.matches(FOCUSABLE_SELECTOR)
    ? target
    : target.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
  const focused = control ?? target;
  focused.id ||= `field-${targetTestId}`;
  focused.focus();
  focused.scrollIntoView?.({ block: "center" });
}

/**
 * The form-level failure summary (D-215): one `Banner variant="error"`
 * (`role="alert"`) at the head of the form that says how many fields need a
 * correction and names each one — field name: error — with a link to the field,
 * and that takes focus when a failure arrives. Inline errors stay beside the
 * fields; the summary is the list, the field is the place. A one-sentence
 * refusal rides the same box through `children`, with the `answer` that
 * carried it. Focus moves when the items or the answer change identity to a
 * present failure, never on a re-render of the same failure.
 */
export function FormErrorSummary({
  items = NO_ITEMS,
  children,
  answer,
  testId,
  className,
}: FormErrorSummaryProps) {
  const { t } = useTranslation("common");
  const boxRef = useRef<HTMLDivElement>(null);
  const hasChildren = children !== undefined && children !== null && children !== false;
  // The deps ARE the arrival: a new items array or a new answer is a new
  // failure and takes focus, even when the answer repeats the last sentence;
  // the same identities re-rendered (typing while a refusal stays) do not.
  useEffect(() => {
    if (items.length > 0 || answer !== undefined) {
      boxRef.current?.focus();
    }
  }, [items, answer]);
  if (items.length === 0 && !hasChildren) return null;
  return (
    <div
      ref={boxRef}
      tabIndex={-1}
      data-testid={testId}
      className={cn("rounded-input", FOCUS_RING, className)}
    >
      <Banner variant="error">
        {items.length > 0 ? (
          <>
            <p className="m-0 font-semibold">
              {t("form.errorSummaryHeading", { total: items.length })}
            </p>
            <ul className="m-0 flex flex-col gap-1 pl-5">
              {items.map((item, index) => {
                const text =
                  item.label === undefined ? item.message : `${item.label}: ${item.message}`;
                const targetTestId = item.targetTestId;
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: two refusals can share one field and one message, so the key carries the position.
                  <li key={`${item.label ?? ""}-${item.message}-${index}`}>
                    {targetTestId === undefined ? (
                      text
                    ) : (
                      <a
                        className={STANDALONE_LINK_CLASSES}
                        href={`#field-${targetTestId}`}
                        onClick={(event) => {
                          event.preventDefault();
                          focusTarget(targetTestId);
                        }}
                      >
                        {text}
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
        {hasChildren ? children : null}
      </Banner>
    </div>
  );
}
