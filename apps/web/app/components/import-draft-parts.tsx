import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { cn, FOCUS_RING } from "./ui/cn";
import { useHydrated } from "./ui/use-hydrated";

/**
 * Review controls shared by both realms: apply, edit, or exclude a draft;
 * choose current or imported values for each conflict; and show provenance.
 * Current values are always the conflict default. Shared copy lives in the
 * `import` namespace. Conflict chips remain neutral because the explicit
 * confirmation, not color, is the decisive action.
 */

// Wire tint identifies imported draft material without using decision amber.
export const DRAFT_CARD_CLASSES =
  "flex flex-col gap-2 rounded-input border border-border-soft bg-wire-tint p-3";

/**
 * The three draft operations. Omitting `onEdit` drops the middle button (mock: link/skill rows).
 * `busy` closes all three for a send; `pressed` names the one whose press that
 * send answers — it spins and keeps the focus, the others are only closed. A
 * caller that names none keeps three closed hands.
 */
export function DraftActs({
  entryKey,
  busy,
  pressed,
  onApply,
  onEdit,
  onDismiss,
}: {
  entryKey: string;
  busy: boolean;
  pressed?: "apply" | "edit" | "dismiss" | undefined;
  onApply: () => void;
  onEdit?: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation("import");
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="solid"
        size="sm"
        busy={pressed === "apply"}
        disabled={busy || pressed === "apply"}
        onClick={onApply}
        data-testid={`import-apply-${entryKey}`}
      >
        {t("review.applyAsIs")}
      </Button>
      {onEdit !== undefined ? (
        <Button
          variant="outline"
          size="sm"
          busy={pressed === "edit"}
          disabled={busy || pressed === "edit"}
          onClick={onEdit}
          data-testid={`import-edit-${entryKey}`}
        >
          {t("review.editApply")}
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        busy={pressed === "dismiss"}
        disabled={busy || pressed === "dismiss"}
        onClick={onDismiss}
        data-testid={`import-dismiss-${entryKey}`}
      >
        {t("review.dismiss")}
      </Button>
    </div>
  );
}

/** Attribution line beneath a draft; callers supply the source wording. */
export function DraftSourceLine({ text, testId }: { text: string; testId?: string }) {
  return (
    <p className="wrap-anywhere m-0 text-fg-faint text-meta" data-testid={testId}>
      {text}
    </p>
  );
}

export interface DraftChoiceOption {
  value: string;
  sourceLabel: string;
}

/**
 * One option row of the two fieldsets below: the label reaches the touch floor
 * and centres its one child, and that child keeps the mark on the value's
 * first line however far the value folds (D-344).
 */
const OPTION_ROW_CLASS = "coarse-hit-target flex items-center rounded-input p-1";
const OPTION_ROW_GROUP_CLASS = "flex min-w-0 flex-1 items-baseline gap-2";

/** The N drafted-value radios shared by both fieldsets below. The first option
 * keeps the legacy `${name}-draft` testid; later options append their position. */
function draftOptionRadios(
  name: string,
  options: readonly DraftChoiceOption[],
  chosen: number | null,
  onChoose: (position: number) => void,
  prefix: string,
) {
  return options.map((option, position) => (
    <label
      key={`${option.value}-${option.sourceLabel}`}
      className={cn(OPTION_ROW_CLASS, FOCUS_RING)}
    >
      <span className={OPTION_ROW_GROUP_CLASS}>
        <input
          type="radio"
          name={name}
          checked={chosen === position}
          onChange={() => onChoose(position)}
          data-testid={position === 0 ? `${name}-draft` : `${name}-draft-${position}`}
        />
        <span className="text-sub">
          <span className="mr-1 text-fg-muted text-meta">{prefix}</span>
          <span className="wrap-anywhere" data-testid="import-draft-value">
            {option.value}
          </span>
          <span className="wrap-anywhere ml-1 text-fg-faint text-meta">{option.sourceLabel}</span>
        </span>
      </span>
    </label>
  ));
}

/**
 * Item-level conflict between the current value and every distinct imported
 * value: callers initialize `side` to current; each imported choice
 * carries its own source attribution.
 */
export function ConflictChoiceFieldset({
  name,
  legend,
  currentValue,
  currentSourceLabel,
  options,
  side,
  onChange,
  testId,
}: {
  name: string;
  legend: string;
  /** `undefined` renders the empty-value placeholder. */
  currentValue: string | undefined;
  /** Provenance label derived from the existing entry's claim. */
  currentSourceLabel?: string;
  /** Every distinct drafted value, canonical order. */
  options: readonly DraftChoiceOption[];
  side: "current" | number;
  onChange: (next: "current" | number) => void;
  testId?: string;
}) {
  const { t } = useTranslation("import");
  return (
    <fieldset disabled={!useHydrated()} className="m-0 flex flex-col gap-1" data-testid={testId}>
      <legend
        className="wrap-anywhere mb-1 text-fg-muted text-meta"
        data-testid={testId === undefined ? undefined : `${testId}-legend`}
      >
        {legend}
      </legend>
      <label className={cn(OPTION_ROW_CLASS, FOCUS_RING)}>
        <span className={OPTION_ROW_GROUP_CLASS}>
          <input
            type="radio"
            name={name}
            checked={side === "current"}
            onChange={() => onChange("current")}
            data-testid={`${name}-current`}
          />
          <span className="text-sub">
            <span className="mr-1 text-fg-muted text-meta">{t("review.currentValue")}</span>
            <span className="wrap-anywhere" data-testid="import-current-value">
              {currentValue ?? t("review.emptyValue")}
            </span>
            {/* Attribute only an actual current value, never the empty placeholder. */}
            {currentSourceLabel === undefined || currentValue === undefined ? null : (
              <span
                className="wrap-anywhere ml-1 text-fg-faint text-meta"
                data-testid={`${name}-current-source`}
              >
                {currentSourceLabel}
              </span>
            )}
          </span>
        </span>
      </label>
      {draftOptionRadios(
        name,
        options,
        side === "current" ? null : side,
        onChange,
        t("review.draftValue"),
      )}
    </fieldset>
  );
}

/**
 * Drafted-values-only choice: a news card's variant field or a
 * multi-value basics card, where no current value competes — the canonical
 * first option is the default, so callers initialize `side` to 0.
 */
export function DraftValueChoiceFieldset({
  name,
  legend,
  options,
  side,
  onChange,
  testId,
}: {
  name: string;
  legend: string;
  options: readonly DraftChoiceOption[];
  side: number;
  onChange: (next: number) => void;
  testId?: string;
}) {
  const { t } = useTranslation("import");
  return (
    <fieldset disabled={!useHydrated()} className="m-0 flex flex-col gap-1" data-testid={testId}>
      <legend className="wrap-anywhere mb-1 text-fg-muted text-meta">{legend}</legend>
      {draftOptionRadios(name, options, side, onChange, t("review.draftValue"))}
    </fieldset>
  );
}
