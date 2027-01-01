import { normalizeSkillTerm } from "@matchwire/schema";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { parseSkillHits } from "../skill-term-hits";
import { Chip } from "../ui/chip";
import { CHIP_SEAT_CLASS, CHIP_SEAT_PROPS } from "../ui/chip-remove-focus";
import { cn } from "../ui/cn";
import { TermCombobox } from "../ui/term-combobox";

/**
 * The search band's skills condition (ADR-0242) — a band-only axis that is
 * never saved and never a frame arm, so this picker lives beside the four
 * shared condition parts rather than inside `conditions-module.tsx`. The
 * vocabulary is exactly the words published jobs that recruit list
 * (`/api/job-skills`): a typed word the vocabulary does not offer is not a
 * chip and stays a keyword, so there is deliberately NO create row
 * (`createLabel` is not passed), no bulk paste, and no empty-input browse — a
 * settled zero-hit search shows the one quiet note and Enter adds nothing. Two
 * spellings that fold to one `normalizeSkillTerm` key are one condition: the
 * second is dropped silently and the hits already chosen are hidden from the list. A
 * chip removed by its × hands the focus the × held to the chip beside it, and
 * the last one to the search field (`chip-remove-focus.ts`).
 */

export interface SearchSkillsPickerProps {
  value: string[];
  onChange: (next: string[]) => void;
  "data-testid"?: string;
}

export function SearchSkillsPicker({
  value,
  onChange,
  "data-testid": testId,
}: SearchSkillsPickerProps) {
  const { t } = useTranslation("search");
  const chosenKeys = new Set(value.map(normalizeSkillTerm));
  const searchField = useRef<HTMLInputElement>(null);
  const add = (label: string) => {
    if (chosenKeys.has(normalizeSkillTerm(label))) return;
    onChange([...value, label]);
  };
  return (
    <div data-testid={testId}>
      <ul aria-label={t("band.skillsChips")} className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {value.length === 0 ? (
          // The same quiet seat the occupation picker keeps while nothing is chosen.
          <li className="text-fg-muted text-meta">{t("band.skillsNone")}</li>
        ) : (
          value.map((skill, index) => (
            <li
              key={skill}
              {...CHIP_SEAT_PROPS}
              className={cn("list-none", CHIP_SEAT_CLASS)}
              data-testid={testId === undefined ? undefined : `${testId}-chip-${index}`}
            >
              {/* The chip's own × (`ChipRemoveButton` × Remove, D-209 / D-237): the name says which skill. */}
              <Chip
                tier={1}
                onRemove={() => onChange(value.filter((entry) => entry !== skill))}
                removeLabel={t("band.skillRemove", { label: skill })}
                removeTestId={testId === undefined ? undefined : `${testId}-chip-${index}-remove`}
                addField={searchField}
              >
                {skill}
              </Chip>
            </li>
          ))
        )}
      </ul>
      <TermCombobox
        mode="multi"
        searchPath="/api/job-skills"
        parseHits={(data) =>
          parseSkillHits(data, (display) => chosenKeys.has(normalizeSkillTerm(display)))
        }
        normalizeTerm={normalizeSkillTerm}
        onPick={(hit) => add(hit.label)}
        emptyNote={t("band.skillsEmpty")}
        placeholder={t("band.skillsPlaceholder")}
        ariaLabel={t("band.skillsSearchLabel")}
        className="mt-1.5 max-w-md"
        inputRef={searchField}
        data-testid={testId}
      />
    </div>
  );
}
