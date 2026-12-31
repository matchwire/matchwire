import { normalizeSkillTerm } from "@matchwire/schema";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { TermCombobox, type TermComboboxHit } from "./ui/term-combobox";

/**
 * Organization-name input with the candidate-side company typeahead: suggestion
 * only — a pick settles plain text, free input always wins, and the value rides
 * a hidden `name` field because the combobox is controlled and carries no name
 * attribute. Field-less on purpose: the listbox must not live inside a <label>.
 * No candidate is selected until ↓, so Enter keeps the name as typed and closes
 * the list (`restOn="input"`).
 *
 * The field owns its row: the input and the consumer's save button sit on one
 * line at every width — the input shrinks, the button keeps its word — and the
 * suggestion list opens under that row at the row's width, so it never lies
 * over the button a person presses to save the name as typed.
 */

const parseCompanyHits = (data: unknown): TermComboboxHit[] => {
  const payload = data as { hits?: Array<{ display: string }> } | undefined;
  return (payload?.hits ?? []).map((hit) => ({
    id: hit.display,
    label: hit.display,
    matchTexts: [hit.display],
  }));
};

export function OrgNameField({
  label,
  labelHidden,
  required,
  defaultValue,
  disabled,
  action,
  "data-testid": testId,
}: {
  label: string;
  /**
   * Draw no label: a heading over the row already says the word, so the same
   * word survives only as the input's accessible name (`aria-label`). The
   * `required` mark rides the visible label and is not drawn either.
   */
  labelHidden?: boolean;
  required?: boolean;
  defaultValue: string;
  /** The field's in-flight face: the input refuses edits while its save runs (§8). */
  disabled?: boolean;
  /** The save button, drawn at the end of the input's row. */
  action: ReactNode;
  "data-testid": string;
}) {
  const { t } = useTranslation("common");
  const [name, setName] = useState(defaultValue);
  return (
    <div>
      {labelHidden === true ? null : (
        <span className="mb-1 flex items-baseline gap-1.5 text-fg-muted text-meta">
          {label}
          {required === true ? (
            <span className="text-fg-faint text-legend">{t("ui.required")}</span>
          ) : null}
        </span>
      )}
      {/* The row, not the input, anchors the list: the combobox root gives up
          its own `relative`, so the list takes the row's width. */}
      <div className="relative flex items-start gap-2.5">
        <TermCombobox
          mode="single"
          value={name}
          onValueChange={setName}
          searchPath="/api/companies"
          parseHits={parseCompanyHits}
          normalizeTerm={normalizeSkillTerm}
          onPick={(hit) => setName(hit.label)}
          restOn="input"
          ariaLabel={label}
          disabled={disabled}
          className="static min-w-0 flex-1"
          inputClassName="h-control"
          data-testid={testId}
        />
        <div className="shrink-0">{action}</div>
      </div>
      <input type="hidden" name="name" value={name} />
    </div>
  );
}
