import type {
  DesiredOfficeFrequency,
  DesiredSalaryRow,
  EmploymentType,
  JobEmploymentFacetOptions,
} from "@matchwire/schema";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { CONDITIONS_EMPLOYMENT_TYPE_ORDER } from "../conditions/conditions-module";
import { employmentTypeLabel } from "../job-labels";
import { cn, FOCUS_RING } from "../ui/cn";
import { LocationPicker } from "../ui/location-picker";
import { OccupationCombobox, type OccupationSelection } from "../ui/occupation-combobox";
import { OfficeFrequencyRange } from "../ui/office-frequency-range";
import { SalaryRows } from "../ui/salary-rows";
import { SearchSkillsPicker } from "./search-skills-picker";

/**
 * The condition band is the search surface's override editor. Its four
 * condition primitives are the same ones composed by
 * `components/conditions/conditions-module.tsx`; `search-band.test.ts`
 * mechanically checks the import specifiers. The skills section
 * (`SearchSkillsPicker`) is this surface's own: a band-only condition that
 * the conditions page never shows and the profile never saves (ADR-0242), so
 * it is composed here and not in the shared module. The employment chip row draws the
 * same fixed vocabulary as the conditions page
 * (`CONDITIONS_EMPLOYMENT_TYPE_ORDER`) so every type is selectable;
 * `jobEmploymentFacetOptions` only annotates each chip with its published-job
 * count (0 when the corpus has none — selecting it is allowed, and an empty
 * result is the honest answer). The row keeps at least one chip pressed — the
 * same rule, and the same sentence, as the conditions page
 * (`conditions:employment.minRequired`): the saved desired employment types
 * are `min(1)`, and "no limit" is spelled by pressing all five. Every edit
 * writes to the URL through the host, keeping this component controlled; the
 * only local state is the refusal note, which the next accepted edit clears.
 *
 * Occupation entries ride the URL as their numbers (`occ` carries occupation ids); the host writes the ids
 * and resolves the display names back on the next load.
 */

export interface SearchBandProps {
  occupations: OccupationSelection[];
  onOccupationsChange: (next: OccupationSelection[]) => void;
  locations: string[];
  onLocationsChange: (next: string[]) => void;
  salaryRows: DesiredSalaryRow[];
  onSalaryRowsChange: (next: DesiredSalaryRow[]) => void;
  /** Always a range: the whole scale is the band's "no condition" (the conditions page's rule). */
  officeFrequency: DesiredOfficeFrequency;
  onOfficeFrequencyChange: (next: DesiredOfficeFrequency) => void;
  employmentOptions: JobEmploymentFacetOptions;
  employmentTypes: EmploymentType[];
  onEmploymentTypesChange: (next: EmploymentType[]) => void;
  /** The band's skill words (ADR-0242) — chosen spellings, never saved. */
  skills: string[];
  onSkillsChange: (next: string[]) => void;
}

const GROUP_HEADING_CLASSES = "m-0 mb-1.5 font-bold text-body text-fg";

export function SearchBand({
  occupations,
  onOccupationsChange,
  locations,
  onLocationsChange,
  salaryRows,
  onSalaryRowsChange,
  officeFrequency,
  onOfficeFrequencyChange,
  employmentOptions,
  employmentTypes,
  onEmploymentTypesChange,
  skills,
  onSkillsChange,
}: SearchBandProps) {
  const { t } = useTranslation("search");
  const [employmentMinRefused, setEmploymentMinRefused] = useState(false);
  const toggleEmploymentType = (type: EmploymentType) => {
    const next = employmentTypes.includes(type)
      ? employmentTypes.filter((value) => value !== type)
      : [...employmentTypes, type];
    if (next.length === 0) {
      setEmploymentMinRefused(true);
      return;
    }
    setEmploymentMinRefused(false);
    // Normalize the SET to display order so the URL's `emp` tokens are order-stable.
    onEmploymentTypesChange(
      CONDITIONS_EMPLOYMENT_TYPE_ORDER.filter((value) => next.includes(value)),
    );
  };
  return (
    // No card of its own: the host's keyword box is the frame.
    <div data-testid="search-band">
      {/*
       * Two independent columns, each its own vertical stack: occupations →
       * skills → office frequency on the left, locations → salary on the
       * right, so a tall left group never pushes the salary rows away from the
       * locations they depend on (D-072). Below `md` the columns unstack in
       * DOM order — occupations, skills, office, locations, salary — with no
       * CSS `order`, so the reading and Tab order equal the visual order at
       * every width (D-103, D-133).
       */}
      <div className="flex flex-col gap-4 md:flex-row md:gap-x-6">
        <div className="flex min-w-0 flex-col gap-4 md:flex-1">
          <section className="min-w-0" data-testid="search-band-group-occ">
            <h3 className={GROUP_HEADING_CLASSES}>{t("band.occupations")}</h3>
            <OccupationCombobox
              value={occupations}
              onChange={onOccupationsChange}
              data-testid="search-band-occupations"
            />
          </section>
          <section className="min-w-0" data-testid="search-band-group-skl">
            <h3 className={GROUP_HEADING_CLASSES}>{t("band.skills")}</h3>
            <SearchSkillsPicker
              value={skills}
              onChange={onSkillsChange}
              data-testid="search-band-skills"
            />
          </section>
          <section className="min-w-0" data-testid="search-band-group-office">
            <h3 className={GROUP_HEADING_CLASSES}>{t("band.workstyle")}</h3>
            <OfficeFrequencyRange
              value={officeFrequency}
              onChange={onOfficeFrequencyChange}
              data-testid="search-band-workstyle"
            />
          </section>
        </div>
        <div className="flex min-w-0 flex-col gap-4 md:flex-1">
          <section className="min-w-0" data-testid="search-band-group-loc">
            <h3 className={GROUP_HEADING_CLASSES}>{t("band.locations")}</h3>
            <LocationPicker
              value={locations}
              onChange={onLocationsChange}
              data-testid="search-band-locations"
            />
          </section>
          <section className="min-w-0" data-testid="search-band-group-sal">
            <h3 className={GROUP_HEADING_CLASSES}>{t("band.salary")}</h3>
            <SalaryRows
              value={salaryRows}
              onChange={onSalaryRowsChange}
              locations={locations}
              data-testid="search-band-salary"
            />
          </section>
        </div>
      </div>
      {/*
       * Employment chips draw the fixed preference vocabulary — the same five
       * values as the conditions page — never the corpus: a type with no
       * published job still renders (count 0) and stays selectable. The
       * GROUP BY over all published jobs only supplies the count note; the
       * current frame never restricts the row.
       */}
      <div className="mt-4 flex flex-wrap items-baseline gap-2 border-border-soft border-t pt-3">
        <span className="text-fg-faint text-sub">{t("band.employment")}</span>
        {CONDITIONS_EMPLOYMENT_TYPE_ORDER.map((type) => {
          const pressed = employmentTypes.includes(type);
          const count = employmentOptions.find((option) => option.value === type)?.count ?? 0;
          return (
            <button
              key={type}
              type="button"
              aria-pressed={pressed}
              onClick={() => toggleEmploymentType(type)}
              className={cn(
                "coarse-hit-target inline-flex cursor-pointer items-center gap-1 rounded-full border px-3 py-1 text-meta",
                pressed
                  ? "border-wire bg-wire-tint text-fg"
                  : "border-border bg-surface text-fg-muted hover:bg-ink-tint",
                FOCUS_RING,
              )}
              data-testid={`search-band-emp-${type}`}
            >
              {employmentTypeLabel(t, type)}
              <span className="text-fg-muted">{count}</span>
            </button>
          );
        })}
      </div>
      {/* The note is only true while one chip is left: a × or reset that restores more chips retires it. */}
      {employmentMinRefused && employmentTypes.length === 1 ? (
        <p className="m-0 mt-1.5 text-error-text text-sub" data-testid="search-band-emp-min-note">
          {t("conditions:employment.minRequired")}
        </p>
      ) : null}
    </div>
  );
}
