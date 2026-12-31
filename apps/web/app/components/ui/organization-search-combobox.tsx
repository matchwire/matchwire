import { companyNameKey } from "@matchwire/schema";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { TermCombobox, type TermComboboxHit } from "./term-combobox";

/**
 * Registered-organization picker over the bounded `/api/organizations` name
 * search (ADR-0203 §5) — the same searchable grammar as skill and work-history
 * company entry (`TermCombobox`). With `createLabel` set it is ONE search-or-add field: typing shows the
 * bounded candidates, picking selects an
 * organization, and a trimmed input whose fold key matches no shown candidate
 * offers the create row — selecting it keeps the typed name as the value.
 * The selection is controlled and writes hidden form fields: a surrounding
 * Form posts the chosen organization id under `orgFieldName`, or — on a
 * typed-name selection — the name under `nameFieldName`; only the active
 * arm's field renders, so the server sees exactly one. Editing the input
 * after a selection clears it (a value must never outlive the text that
 * named it). Hits ride `TermComboboxHit` (`matchTexts`/`sublabel`): a
 * declared known name that surfaced the hit (`matchedName`) renders
 * as a quiet attribution under the official name and counts as covered text.
 */

export type OrganizationSearchSelection =
  /** A registered organization the person picked from the candidates. */
  | { kind: "organization"; id: string; name: string }
  /** The typed name kept as-is — no candidate covered it (search-or-add). */
  | { kind: "typedName"; name: string };

export interface OrganizationSearchComboboxProps {
  /** Hidden form field name the selected organization id posts under. */
  orgFieldName: string;
  /** Hidden form field name a typed-name selection posts under (search-or-add only). */
  nameFieldName?: string;
  /** Controlled selection; null = nothing chosen yet. */
  value: OrganizationSearchSelection | null;
  onChange: (next: OrganizationSearchSelection | null) => void;
  /** Accessible name for the input. */
  label: string;
  /**
   * Create-row copy for the trimmed input (search-or-add). Omitted =
   * pick-only: a name that is not a registered organization is not a value.
   */
  createLabel?: (text: string) => string;
  /** Shown when a settled search has zero hits (consumer-owned copy); pick-only mode. */
  emptyNote?: string;
  placeholder?: string;
  id?: string;
  disabled?: boolean;
  /** Extra input classes (e.g. `h-control` beside a button in one row) — `TermCombobox`'s own hole. */
  inputClassName?: string;
  "data-testid"?: string;
}

function parseHits(data: unknown, knownAs: (name: string) => string): TermComboboxHit[] {
  const payload = data as
    | { hits?: Array<{ id: string; name: string; matchedName?: string }> }
    | undefined;
  // A known-name hit keeps the official name as the primary label
  // and attributes itself with a quiet known as {name} sublabel — never a second
  // row, never a demoted official name. The matched declared name joins
  // `matchTexts` so a typed known name counts as covered and the create row
  // stays away (the person is not naming a different company).
  return (payload?.hits ?? []).map((hit) => ({
    id: hit.id,
    label: hit.name,
    ...(hit.matchedName === undefined
      ? { matchTexts: [hit.name] }
      : { sublabel: knownAs(hit.matchedName), matchTexts: [hit.name, hit.matchedName] }),
  }));
}

export function OrganizationSearchCombobox({
  orgFieldName,
  nameFieldName,
  value,
  onChange,
  label,
  createLabel,
  emptyNote,
  placeholder,
  id,
  disabled,
  inputClassName,
  "data-testid": testId,
}: OrganizationSearchComboboxProps) {
  const { t } = useTranslation("common");
  // The filter text exists only in the unselected state: while something is
  // selected the input displays its name, and any edit clears the selection
  // first (the value must never outlive the text that named it).
  const [query, setQuery] = useState("");
  return (
    <div data-testid={testId}>
      <TermCombobox
        mode="single"
        value={value === null ? query : value.name}
        onValueChange={(next) => {
          if (value !== null) onChange(null);
          setQuery(next);
        }}
        searchPath="/api/organizations"
        parseHits={(data) => parseHits(data, (name) => t("orgSearch.knownAs", { name }))}
        // The create-row gate's client mirror is the company-name fold KEY: width, whitespace, and
        // case variance of a shown
        // candidate still count as covered, so the create row appears only
        // for a name no candidate spells.
        normalizeTerm={companyNameKey}
        onPick={(hit) => {
          onChange({ kind: "organization", id: hit.id, name: hit.label });
          setQuery("");
        }}
        createLabel={createLabel}
        onCreate={(text) => {
          onChange({ kind: "typedName", name: text });
          setQuery("");
        }}
        emptyNote={emptyNote}
        disabled={disabled}
        placeholder={placeholder}
        ariaLabel={label}
        id={id}
        inputClassName={inputClassName}
        data-testid={testId}
      />
      {/* The selection travels as ONE form field — the active arm's only —
          so the action's XOR reads exactly what the person chose. */}
      {value === null || value.kind === "organization" ? (
        <input
          type="hidden"
          name={orgFieldName}
          value={value === null ? "" : value.id}
          data-testid={testId === undefined ? undefined : `${testId}-value`}
        />
      ) : null}
      {nameFieldName !== undefined && value?.kind === "typedName" ? (
        <input
          type="hidden"
          name={nameFieldName}
          value={value.name}
          data-testid={testId === undefined ? undefined : `${testId}-typed-name`}
        />
      ) : null}
    </div>
  );
}
