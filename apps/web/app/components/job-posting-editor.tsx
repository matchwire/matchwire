import {
  annualSalaryFacetRow,
  type CandidateSalaryFacetRow,
  type CertificationRequirement,
  type ContractPeriod,
  type DesiredOfficeFrequency,
  EDUCATION_LEVELS,
  type EducationLevel,
  type EmploymentType,
  type ImportDraftResolution,
  type JobImportConflict,
  type JobImportPublicFact,
  type JobImportReview,
  JOB_OCCUPATIONS_CEILING,
  type JobMaterialKind,
  type JobMaterialStage,
  type JobPeople,
  type JobContact,
  type JobPosting,
  canonicalizeJobLocations,
  desiredLocationFacetEntries,
  jobLocationsOf,
  jobPostingPublishReadiness,
  type JobPostingPublishItemId,
  type JobStaffPerson,
  type LaborConditions,
  LANGUAGE_LEVELS,
  type LanguageCode,
  type LanguageLevel,
  type LanguageRequirement,
  languageName,
  type MaterialNecessity,
  type MaterialRequirement,
  normalizeSkillTerm,
  officeFrequencyRangeToRemote,
  type SalaryRange,
  salaryRangeSchema,
  type SkillNecessity,
  type SkillRequirement,
  type SmokingPolicy,
  type SocialInsuranceKind,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useFetcher, useNavigation, useSubmit } from "react-router";
import { salaryFacetToken } from "../candidate-facet-codec";
import { formatNumber } from "../lib/intl-format";
import { prune } from "../lib/prune";
import { usePressedHand } from "../lib/use-in-page-save";
import { JobImportReviewPanel } from "./job-import-review-panel";
import {
  type JobPostingErrorTarget,
  jobPostingErrorSummaryItems,
  splitJobPostingFieldErrors,
} from "./job-posting-field-errors";
import { employmentTypeOptions, publishItemLabels } from "./job-labels";
import { JobPostingPreview } from "./job-posting-preview";
import { MdEditor } from "./md-editor";
import { useProfileDirtyState } from "./profile-dirty-state";
import { RewriteHands } from "./rewrite-parts";
import { currencyOptions, legacyCurrencyLabel } from "./salary-labels";
import { parseSkillHits } from "./skill-term-hits";
import { LIST_FRAME_PROPS } from "./ui/answer-leave-focus";
import { Banner } from "./ui/banner";
import { FormErrorSummary } from "./ui/form-error-summary";
import { Button } from "./ui/button";
import { Card, CardTitle } from "./ui/card";
import { Checkbox } from "./ui/checkbox";
import { Chip, type ChipRemoveProps } from "./ui/chip";
import { CHIP_SEAT_CLASS, CHIP_SEAT_PROPS } from "./ui/chip-remove-focus";
import { cn, FOCUS_RING } from "./ui/cn";
import { Confirm } from "./ui/confirm";
import { Field } from "./ui/field";
import { Input } from "./ui/input";
import { LanguageCombobox } from "./ui/language-combobox";
import { LocationPicker } from "./ui/location-picker";
import { OccupationCombobox, type OccupationSelection } from "./ui/occupation-combobox";
import { OfficeFrequencyRange } from "./ui/office-frequency-range";
import { PersonChipAvatar } from "./ui/person-chip";
import { Select } from "./ui/select";
import { TermCombobox } from "./ui/term-combobox";
import { heardReadFailure } from "../lib/timed-read-failure";
import type { TitleSuggestionCarry, TitleSuggestions } from "../lib/title-suggestion-carry";
import { isReadFailed, type ReadFailed, type TransportFailed } from "../lib/transport-failure";

/**
 * Debounce for the title → occupation-suggestions read; the same
 * beat as `TermCombobox`'s search debounce so the two reads feel alike.
 */
const OCCUPATION_SUGGESTION_DEBOUNCE_MS = 300;

/** Annual pay fields display units of 10,000 yen and store individual yen. */
const JPY_PER_MAN_YEN = 10_000;

/** True when `answer` is a read that reached the server and answered exactly this title. */
function answersTitle(
  answer: TitleSuggestions | ReadFailed | undefined,
  title: string,
): answer is TitleSuggestions {
  return answer !== undefined && !isReadFailed(answer) && answer.title === title;
}

/**
 * Single job-brief workspace: published-content form, assigned people,
 * delegation, and a consequence rail covering readiness, candidate count,
 * preview, and publication flow. Client controls constrain enum choices, but
 * the server reparses the assembled document with canonical Zod. This
 * component never reimplements contract validation.
 *
 * - Description uses the controlled shared MdEditor and four fixed section
 *   insertions; no invented structured fields.
 * - JPY yearly salary displays two ten-thousand-yen inputs and stores raw yen.
 *   Other currencies and units keep raw numeric values.
 * - A six-level office-frequency range replaces the three-value remote select.
 *   Saving mirrors a range through `officeFrequencyRangeToRemote`; no range
 *   preserves existing remote data. The UI does not expose that mapping.
 * - Hiring organization name and website are not editable. The server always
 *   writes `viewerOrganizationName`; it appears only in checks and preview.
 * - One save composes posting and people. A posting version conflict fails
 *   before any people write.
 */

/** No answer: the fit count's hand is not pressed, or no press has been answered. */
const NO_COUNT_ANSWER = Symbol("no count answer");

export type SaveResult =
  | { ok: true; version: number }
  /** Auxiliary result used by the import-rail fetcher, not normal actionData. */
  | { ok: true; registered?: number }
  /** The publish rail's `_panel` answer: the posting went live (the route lands in the room). */
  | { ok: true; published: true }
  | { error: string }
  | { fieldErrors: Array<{ path: string; message: string }> }
  | { peopleError: string }
  | { unmetItems: string[] }
  /**
   * A send cut off before the server's verdict (the route's `clientAction`):
   * the route's face says so in its own Banner, so the editor keeps every
   * field and shows no refusal of its own (D-248).
   */
  | TransportFailed
  | undefined;

/**
 * The page's in-page save rail handed down by the brief route —
 * route-owned so the editor's version-keyed remount (the post-save reseed)
 * can neither drop the completion toast nor reset the rail's state.
 */
export interface EditorSaveRail {
  /** Dispatches the assembled payload on the rail; false = ignored (in flight). */
  submitPayload: (formData: FormData) => boolean;
  /** True while a rail save runs — folded into the page-wide `busy`. */
  busy: boolean;
  /** The rail's latest response — joins the banner/inline-error sources. */
  data: SaveResult;
}

function salaryUnitOptions(t: TFunction): ReadonlyArray<[SalaryRange["unit"], string]> {
  return [
    ["YEAR", t("jobs:editor.salaryUnit.YEAR")],
    ["MONTH", t("jobs:editor.salaryUnit.MONTH")],
    ["HOUR", t("jobs:editor.salaryUnit.HOUR")],
  ];
}

// Reuse salary-label currency options with the conditions surface.

function socialInsuranceOptions(t: TFunction): ReadonlyArray<[SocialInsuranceKind, string]> {
  return [
    ["health_insurance", t("jobs:editor.insurance.health_insurance")],
    ["employees_pension", t("jobs:editor.insurance.employees_pension")],
    ["employment_insurance", t("jobs:editor.insurance.employment_insurance")],
    ["workers_compensation", t("jobs:editor.insurance.workers_compensation")],
  ];
}

function materialKindOptions(t: TFunction): ReadonlyArray<[JobMaterialKind, string]> {
  return [
    ["work_history", t("jobs:editor.materials.kind.work_history")],
    ["resume", t("jobs:editor.materials.kind.resume")],
    ["portfolio", t("jobs:editor.materials.kind.portfolio")],
    ["other", t("jobs:editor.materials.kind.other")],
  ];
}

function materialStageOptions(t: TFunction): ReadonlyArray<[JobMaterialStage, string]> {
  return [
    ["match", t("jobs:editor.materials.stage.match")],
    ["scheduling", t("jobs:editor.materials.stage.scheduling")],
    ["interview_passed", t("jobs:editor.materials.stage.interview_passed")],
  ];
}

function materialNecessityOptions(t: TFunction): ReadonlyArray<[MaterialNecessity, string]> {
  return [
    ["required", t("jobs:editor.materials.necessity.required")],
    ["optional", t("jobs:editor.materials.necessity.optional")],
  ];
}

/** Labels for the job-side 5-level language ladder (LANGUAGE_LEVELS); keys are intentionally literal per `docs/i18n.md`. */
function languageLevelLabels(t: TFunction): Record<LanguageLevel, string> {
  return {
    none: t("jobs:editor.requirements.languageLevel.none"),
    basic: t("jobs:editor.requirements.languageLevel.basic"),
    conversational: t("jobs:editor.requirements.languageLevel.conversational"),
    business: t("jobs:editor.requirements.languageLevel.business"),
    fluent: t("jobs:editor.requirements.languageLevel.fluent"),
  };
}

/** One-line description per rung, rendered inside each option — `none` carries the disclosed-not-required vs undisclosed distinction. */
function languageLevelHints(t: TFunction): Record<LanguageLevel, string> {
  return {
    none: t("jobs:editor.requirements.languageLevelHint.none"),
    basic: t("jobs:editor.requirements.languageLevelHint.basic"),
    conversational: t("jobs:editor.requirements.languageLevelHint.conversational"),
    business: t("jobs:editor.requirements.languageLevelHint.business"),
    fluent: t("jobs:editor.requirements.languageLevelHint.fluent"),
  };
}

/** Labels for the EDUCATION_LEVELS ladder as minimum-education (at least) choices. */
function educationLevelLabels(t: TFunction): Record<EducationLevel, string> {
  return {
    none: t("jobs:editor.requirements.educationLevel.none"),
    high_school: t("jobs:editor.requirements.educationLevel.high_school"),
    associate: t("jobs:editor.requirements.educationLevel.associate"),
    bachelor: t("jobs:editor.requirements.educationLevel.bachelor"),
    master: t("jobs:editor.requirements.educationLevel.master"),
    doctorate: t("jobs:editor.requirements.educationLevel.doctorate"),
  };
}

/** One-line description per education rung — `none` carries the disclosed-not-required vs unset distinction. */
function educationLevelHints(t: TFunction): Record<EducationLevel, string> {
  return {
    none: t("jobs:editor.requirements.educationLevelHint.none"),
    high_school: t("jobs:editor.requirements.educationLevelHint.high_school"),
    associate: t("jobs:editor.requirements.educationLevelHint.associate"),
    bachelor: t("jobs:editor.requirements.educationLevelHint.bachelor"),
    master: t("jobs:editor.requirements.educationLevelHint.master"),
    doctorate: t("jobs:editor.requirements.educationLevelHint.doctorate"),
  };
}

function smokingMeasureOptions(t: TFunction): ReadonlyArray<[SmokingPolicy["measures"], string]> {
  return [
    ["no_smoking_indoors", t("jobs:editor.smoking.no_smoking_indoors")],
    ["designated_smoking_area", t("jobs:editor.smoking.designated_smoking_area")],
    ["smoking_allowed", t("jobs:editor.smoking.smoking_allowed")],
    ["other", t("jobs:editor.smoking.other")],
  ];
}

const SECTION_CLASSES =
  "m-0 flex min-w-0 flex-col gap-4 rounded-card border border-border-soft bg-surface p-5 shadow-card";
// A repeated row inside a section: a rule above every row but the first.
const ROW_CLASSES =
  "flex min-w-0 flex-col gap-3 border-border-soft border-t py-4 first:border-t-0 first:pt-0 last:pb-0";
// A group of checkboxes that is one field of its section.
const FIELD_GROUP_CLASSES = "m-0 flex min-w-0 flex-col gap-3";
// Floated, so the name is the first line inside the card and the card's top
// border stays whole; a floated legend is an ordinary flex item.
const LEGEND_CLASSES = "float-left w-full font-semibold text-fg text-title";
const WIDGET_LABEL_CLASSES = "mb-1 block text-meta text-fg-muted";

/**
 * Contract-sourced salary defaults (currency/unit for a posting that has no
 * `baseSalary` yet) — derived from the schema's own field defaults, never
 * re-stated as literals here; the editor injects nothing.
 */
const SALARY_DEFAULTS = salaryRangeSchema.parse({});

function EditorField({
  label,
  value,
  onChange,
  testId,
  type = "text",
  required = false,
  error,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  testId: string;
  type?: string;
  /** Display-only required marker; the canonical server parse remains the gate. */
  required?: boolean;
  error?: string;
}) {
  return (
    <Field label={label} required={required} error={error} errorTestId={`${testId}-error`}>
      <Input
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        invalid={error !== undefined}
        data-testid={testId}
      />
    </Field>
  );
}

/**
 * The error box for a widget that is not `Field`-wrapped (a chip list, a
 * picker, the Markdown editor): its own `role="alert"`, and an `id` when the
 * widget's control describes itself with it.
 */
function InlineFieldError({
  message,
  testId,
  id,
}: {
  message: string | undefined;
  testId: string;
  id?: string;
}) {
  return message === undefined ? null : (
    <span
      id={id}
      role="alert"
      className="mt-1 block text-error-text text-sub"
      data-testid={`${testId}-error`}
    >
      {message}
    </span>
  );
}

/**
 * The org-required marker for labels that are not `Field`-wrapped (span
 * labels, fieldset legends) — the same catalog string `Field` renders for its
 * own `required` prop, so the two ways of marking read identically, and the
 * same separate word in the accessible name (D-215). Never an input
 * constraint: drafts still save half-finished; the requirement binds at
 * publish through the gate overlay.
 */
function RequiredBadge() {
  const { t } = useTranslation("common");
  return (
    <>
      {" "}
      <span className="ml-1.5 font-normal text-fg-faint text-legend">{t("ui.required")}</span>
    </>
  );
}

/**
 * One term-axis chip field: chip row + the shared `TermCombobox` typeahead
 * over a harvested aggregate (`/api/skills` unless the caller points it
 * elsewhere), Field-less — the chip list is not a labelable control and the
 * listbox must not live inside a `<label>`. Picking an existing display or
 * the create-as-typed row appends a chip; the IME 3-form Enter guard is the
 * combobox's own. The duplicate guard (`isDuplicate` — `normalizeSkillTerm`-
 * key membership over the caller's population, the caller's closure owns the
 * fold) gates shown hits, the create row, and the append itself, so a
 * case/width respelling never lands. Copy (create row, remove
 * aria) defaults to the skills wording; a non-skill lane passes its own. A chip removed by its
 * × hands the focus the × held to the chip
 * beside it, and the last one to the typeahead (`chip-remove-focus.ts`).
 */
export function SkillChipsField({
  label,
  values,
  onChange,
  isDuplicate,
  testId,
  searchPath = "/api/skills",
  createLabel,
  removeLabel,
}: {
  label: string;
  values: readonly string[];
  onChange: (next: readonly string[]) => void;
  /** Normalized-key membership over the lane's population — the add guard. */
  isDuplicate: (name: string) => boolean;
  testId: string;
  /** Typeahead resource route; the payload shape is `parseSkillHits`'s `{display}` rows. */
  searchPath?: string;
  /** Create-as-typed row copy; defaults to the skills catalog line. */
  createLabel?: (name: string) => string;
  /** Chip-remove button aria copy; defaults to the skills catalog line. */
  removeLabel?: (name: string) => string;
}) {
  const { t } = useTranslation("jobs");
  const createLine = createLabel ?? ((name: string) => t("editor.skills.createOption", { name }));
  const removeLine = removeLabel ?? ((name: string) => t("editor.skills.remove", { name }));
  const addField = useRef<HTMLInputElement>(null);
  const add = (name: string) => {
    if (name === "" || isDuplicate(name)) return;
    onChange([...values, name]);
  };
  return (
    <div data-testid={testId}>
      <span className={WIDGET_LABEL_CLASSES}>{label}</span>
      {values.length > 0 ? (
        <ul className="m-0 mb-2 flex list-none flex-wrap gap-2 p-0" data-testid={`${testId}-chips`}>
          {values.map((name, index) => (
            <li key={name} {...CHIP_SEAT_PROPS} className={CHIP_SEAT_CLASS}>
              <Chip
                tier={2}
                data-testid={`${testId}-chip-${index}`}
                onRemove={() => onChange(values.filter((kept) => kept !== name))}
                removeLabel={removeLine(name)}
                removeTestId={`${testId}-remove-${index}`}
                addField={addField}
              >
                {name}
              </Chip>
            </li>
          ))}
        </ul>
      ) : null}
      <TermCombobox
        mode="multi"
        searchPath={searchPath}
        parseHits={(data) => parseSkillHits(data, isDuplicate)}
        normalizeTerm={normalizeSkillTerm}
        onPick={(hit) => add(hit.label)}
        createLabel={createLine}
        canCreate={(name) => !isDuplicate(name)}
        onCreate={add}
        ariaLabel={t("editor.skills.input", { label })}
        inputClassName="h-control"
        inputRef={addField}
        data-testid={testId}
      />
    </div>
  );
}

/** Editor draft of the labor-condition group (strings stay raw until assemble). */
interface ConditionsDraft {
  placeOfWork: string;
  placeOfWorkChangeScope: string;
  workScopeChange: string;
  contractType: "" | ContractPeriod["type"];
  contractEndDate: string;
  renewalCriteria: string;
  probation: "" | "none" | "exists";
  probationDetail: string;
  hasWorkingHours: boolean;
  workStart: string;
  workEnd: string;
  breakMinutes: string;
  overtime: boolean;
  holidays: string;
  /** Empty array explicitly means not applicable; absence means undisclosed. */
  insuranceNoneApply: boolean;
  insurance: SocialInsuranceKind[];
  smokingMeasures: "" | SmokingPolicy["measures"];
  smokingNote: string;
}

function conditionsDraft(source: LaborConditions | undefined): ConditionsDraft {
  return {
    placeOfWork: source?.placeOfWork ?? "",
    placeOfWorkChangeScope: source?.placeOfWorkChangeScope ?? "",
    workScopeChange: source?.workScopeChange ?? "",
    contractType: source?.contractPeriod?.type ?? "",
    contractEndDate: source?.contractPeriod?.endDate ?? "",
    renewalCriteria: source?.contractPeriod?.renewalCriteria ?? "",
    probation: source?.probation === undefined ? "" : source.probation.exists ? "exists" : "none",
    probationDetail: source?.probation?.detail ?? "",
    hasWorkingHours: source?.workingHours !== undefined,
    workStart: source?.workingHours?.start ?? "",
    workEnd: source?.workingHours?.end ?? "",
    breakMinutes: source?.workingHours?.breakMinutes?.toString() ?? "",
    overtime: source?.workingHours?.overtime ?? false,
    holidays: source?.workingHours?.holidays ?? "",
    insuranceNoneApply:
      source?.socialInsurance !== undefined && source.socialInsurance.length === 0,
    insurance: source?.socialInsurance ?? [],
    smokingMeasures: source?.smokingPolicy?.measures ?? "",
    smokingNote: source?.smokingPolicy?.note ?? "",
  };
}

function assembleConditions(draft: ConditionsDraft): LaborConditions | undefined {
  const conditions = {
    placeOfWork: draft.placeOfWork,
    placeOfWorkChangeScope: draft.placeOfWorkChangeScope,
    workScopeChange: draft.workScopeChange,
    contractPeriod:
      draft.contractType === ""
        ? undefined
        : {
            type: draft.contractType,
            endDate: draft.contractType === "fixed_term" ? draft.contractEndDate : "",
            renewalCriteria: draft.contractType === "fixed_term" ? draft.renewalCriteria : "",
          },
    probation:
      draft.probation === ""
        ? undefined
        : { exists: draft.probation === "exists", detail: draft.probationDetail },
    workingHours: draft.hasWorkingHours
      ? {
          start: draft.workStart,
          end: draft.workEnd,
          breakMinutes: draft.breakMinutes === "" ? undefined : Number(draft.breakMinutes),
          overtime: draft.overtime,
          holidays: draft.holidays,
        }
      : undefined,
    socialInsurance: draft.insuranceNoneApply
      ? []
      : draft.insurance.length > 0
        ? draft.insurance
        : undefined,
    smokingPolicy:
      draft.smokingMeasures === ""
        ? undefined
        : { measures: draft.smokingMeasures, note: draft.smokingNote },
  };
  const pruned = prune(conditions) as LaborConditions;
  // socialInsurance: [] survives the prune (an array is a value, not an
  // empty string) — exactly the "none apply" state the contract keeps.
  return Object.keys(pruned).length === 0 ? undefined : pruned;
}

/** One submission-material row (detail stays a raw string until assemble). */
export interface MaterialRowDraft {
  kind: JobMaterialKind;
  detail: string;
  stage: JobMaterialStage;
  necessity: MaterialNecessity;
}

/** The row an add press appends — the first value of each contract vocabulary. */
export const EMPTY_MATERIAL_ROW: MaterialRowDraft = {
  kind: "work_history",
  detail: "",
  stage: "match",
  necessity: "required",
};

function materialRowDrafts(source: readonly MaterialRequirement[] | undefined): MaterialRowDraft[] {
  return (source ?? []).map((requirement) => ({
    kind: requirement.kind,
    detail: requirement.detail ?? "",
    stage: requirement.stage,
    necessity: requirement.necessity,
  }));
}

/**
 * Rows assemble in row order; an empty detail vanishes in the caller's
 * `prune`, so the contract's trimmed-non-empty detail never receives "".
 */
function assembleMaterialRequirements(
  materials: readonly MaterialRowDraft[],
): MaterialRequirement[] {
  return materials.map((row) => ({
    kind: row.kind,
    detail: row.detail,
    stage: row.stage,
    necessity: row.necessity,
  }));
}

/**
 * One language-requirement row. `text` is the combobox's controlled display
 * name (the LanguageCombobox flow: typing invalidates the settled `code`, a
 * pick settles both). A row missing either half is visible draft state that
 * never assembles.
 */
export interface LanguageRowDraft {
  code: LanguageCode | "";
  text: string;
  level: LanguageLevel | "";
}

/** The row an add press appends — nothing settled yet, so a save drops it. */
export const EMPTY_LANGUAGE_ROW: LanguageRowDraft = { code: "", text: "", level: "" };

/** The editor's widget state — every field a widget manages, strings raw. */
export interface PostingDraft {
  title: string;
  description: string;
  employmentType: "" | EmploymentType;
  /** Side-job acceptance as a 3-state select; "" = undeclared (absent). */
  sideJobAcceptance: "" | "true" | "false";
  sideJobAcceptanceDetail: string;
  /** The recruiting entity's one-line address (`hiringOrganization.address`); "" = absent. */
  hiringOrganizationAddress: string;
  /** Employer contact, three raw strings; all empty = absent, a note alone is refused by the server. */
  contactPhone: string;
  contactEmail: string;
  contactNote: string;
  /** Required skills enter matching through `requiredSkillNames`. */
  skillsRequired: readonly string[];
  /** Preferred skills inform review but do not enter the matching predicate. */
  skillsPreferred: readonly string[];
  /** Declared submission materials, one row per document. */
  materials: readonly MaterialRowDraft[];
  /** Language requirements, one row per language (unsettled rows drop at assemble). */
  languageRequirements: readonly LanguageRowDraft[];
  /** Minimum education level; "" = unset (absent = undisclosed). */
  educationLevel: EducationLevel | "";
  /** Required certification names, one chip per requirement; [] = none stated (absent). */
  certifications: readonly string[];
  /** Occupations as registered by staff — `{ id, name }` references (ADR-0237). */
  occupations: readonly OccupationSelection[];
  /**
   * Work locations as the mixed country/region list (LocationPreference
   * codes), insertion-ordered; [] means unset. The picker owns uniqueness
   * and whole-country absorption (withLocationPreference).
   */
  jobLocations: readonly string[];
  /**
   * Six-level office-frequency range. Assembly mirrors a set range to
   * `remote`; unset preserves the stored remote value.
   */
  officeFrequency: DesiredOfficeFrequency | undefined;
  applicantLocationType: "" | "anywhere" | "countries";
  applicantCountries: readonly string[];
  salaryCurrency: string;
  salaryUnit: SalaryRange["unit"];
  /** Stored-scale strings; the widget alone adapts raw JPY to ten-thousand-yen display. */
  salaryMin: string;
  salaryMax: string;
  conditions: ConditionsDraft;
}

/** The picker's initial country tier: the first stored entry's country, else JP. */
function initialLocationCountry(posting: JobPosting): string {
  const firstEntryCountry = jobLocationsOf(posting)[0]?.slice(0, 2);
  return firstEntryCountry ?? "JP";
}

/**
 * Legacy flat flow-in normalization: the flat `skills` contract
 * allows duplicates, padding, and empty strings (plain `z.array(z.string())`)
 * — and older editors could persist duplicates. The chip
 * lanes feed `skillRequirements`, whose names are trimmed-nonempty and
 * unique, so an unnormalized flow-in would hard-block the very next save.
 * Trim, drop empties, exact-name dedupe (order-preserving).
 */
function normalizedSkillNames(names: readonly string[]): string[] {
  const trimmed = names.map((name) => name.trim()).filter((name) => name !== "");
  return trimmed.filter((name, index) => trimmed.indexOf(name) === index);
}

/**
 * User-initiated lane flow-in dedupe (`fillLane`): trim, drop empties, and
 * drop names whose `normalizeSkillTerm` key is already held or repeats within
 * the batch — the same fold the chip input's add guard uses, so a flow-in
 * cannot land the case/width respelling the typeahead just blocked.
 * Stored-data assembly (`normalizedSkillNames`, the flat mirror) deliberately
 * keeps its exact-name fold: saved postings must reassemble unchanged.
 */
export function dedupeSkillAdditions(held: readonly string[], names: readonly string[]): string[] {
  const keys = new Set(held.map((name) => normalizeSkillTerm(name)));
  const additions: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (name === "") continue;
    const key = normalizeSkillTerm(name);
    if (keys.has(key)) continue;
    keys.add(key);
    additions.push(name);
  }
  return additions;
}

/**
 * Initial widget state for `initialPosting` (exported for the round-trip
 * tests). `languageNameOf` resolves a stored code's display name for the
 * combobox text (the editor passes the `languages` catalog); the default
 * identity keeps the pure round-trip tests display-independent — `text` never
 * enters {@link assemblePosting}.
 */
export function postingDraft(
  posting: JobPosting,
  languageNameOf: (code: LanguageCode) => string = (code) => code,
): PostingDraft {
  return {
    title: posting.title,
    description: posting.description,
    employmentType: posting.employmentType ?? "",
    sideJobAcceptance:
      posting.sideJobAcceptance === undefined
        ? ""
        : posting.sideJobAcceptance.available
          ? "true"
          : "false",
    sideJobAcceptanceDetail: posting.sideJobAcceptance?.detail ?? "",
    hiringOrganizationAddress: posting.hiringOrganization.address ?? "",
    contactPhone: posting.contact?.phone ?? "",
    contactEmail: posting.contact?.email ?? "",
    contactNote: posting.contact?.note ?? "",
    // Prefer ordered `skillRequirements` lanes. Legacy flat skills flow into
    // Required so the editor never opens empty; Preferred must not guess at
    // required-versus-desired intent.
    skillsRequired:
      posting.skillRequirements !== undefined
        ? posting.skillRequirements
            .filter((requirement) => requirement.necessity === "required")
            .map((requirement) => requirement.name)
        : normalizedSkillNames(posting.skills ?? []),
    skillsPreferred:
      posting.skillRequirements
        ?.filter((requirement) => requirement.necessity === "preferred")
        .map((requirement) => requirement.name) ?? [],
    materials: materialRowDrafts(posting.materialRequirements),
    languageRequirements: (posting.languageRequirements ?? []).map((requirement) => ({
      code: requirement.language,
      text: languageNameOf(requirement.language),
      level: requirement.level,
    })),
    educationLevel: posting.educationRequirement?.minLevel ?? "",
    certifications: (posting.certificationRequirements ?? []).map(
      (requirement) => requirement.name,
    ),
    // The editor's rows are the loader's filled references (every entry
    // carries the viewer's-language name). A reference that reached here
    // unfilled keeps its number as the chip's text instead of being dropped,
    // so the next save never loses an occupation; the save choke keeps the
    // number alone either way.
    occupations: (posting.occupations ?? []).map((occupation) => ({
      id: occupation.id,
      name: occupation.name ?? occupation.id,
    })),
    jobLocations: [...jobLocationsOf(posting)],
    officeFrequency: posting.officeFrequency,
    applicantLocationType: posting.applicantLocation?.type ?? "",
    applicantCountries:
      posting.applicantLocation?.type === "countries" ? posting.applicantLocation.countries : [],
    salaryCurrency: posting.baseSalary?.currency ?? SALARY_DEFAULTS.currency,
    salaryUnit: posting.baseSalary?.unit ?? SALARY_DEFAULTS.unit,
    salaryMin: posting.baseSalary?.min?.toString() ?? "",
    salaryMax: posting.baseSalary?.max?.toString() ?? "",
    conditions: conditionsDraft(posting.laborConditions),
  };
}

/**
 * The two chip lanes assemble into `skillRequirements` — required
 * lane first (in lane order), then the preferred lane. Carry-over is
 * non-destructive: a same-name
 * entry in `initialPosting.skillRequirements` donates its `minProficiency`/
 * `detail` (fields the form has no widget for — e.g. written over MCP).
 * Lookup is exact-name FIRST (stored uniqueness is verbatim-only, so two
 * spellings of one normalized term may legally coexist with different
 * floors — each keeps its own), falling back to normalized-name
 * (`normalizeSkillTerm` — the matching fold consumes `minProficiency`
 * under that same fold, so a chip respelling in case/width must not
 * silently drop the floor), even across an axis move; `necessity` always
 * follows the lane the chip sits in NOW. `undefined` sub-fields vanish in
 * the caller's `prune`.
 */
function assembleSkillRequirements(
  initialPosting: JobPosting,
  draft: PostingDraft,
): SkillRequirement[] {
  const entry = (name: string, necessity: SkillNecessity): SkillRequirement => {
    const key = normalizeSkillTerm(name);
    const carried =
      initialPosting.skillRequirements?.find((requirement) => requirement.name === name) ??
      initialPosting.skillRequirements?.find(
        (requirement) => normalizeSkillTerm(requirement.name) === key,
      );
    return { name, necessity, minProficiency: carried?.minProficiency, detail: carried?.detail };
  };
  return [
    ...draft.skillsRequired.map((name) => entry(name, "required")),
    ...draft.skillsPreferred.map((name) => entry(name, "preferred")),
  ];
}

/**
 * Settled rows (code AND level both picked) assemble in row order;
 * unsettled rows drop — a row's existence discloses only once both halves
 * are stated. Carry-over is non-destructive like
 * {@link assembleSkillRequirements}: a same-code entry in
 * `initialPosting.languageRequirements` donates its `detail` (a field the
 * form has no widget for — e.g. written over MCP). The closed vocabulary
 * needs no normalization fold — lookup is code equality. Duplicate codes
 * pass through to the schema's unique refine (the save-side guarantee); the
 * row list shows the live inline error before that.
 */
function assembleLanguageRequirements(
  initialPosting: JobPosting,
  rows: readonly LanguageRowDraft[],
): LanguageRequirement[] {
  const requirements: LanguageRequirement[] = [];
  for (const row of rows) {
    if (row.code === "" || row.level === "") continue;
    const carried = initialPosting.languageRequirements?.find(
      (requirement) => requirement.language === row.code,
    );
    requirements.push({ language: row.code, level: row.level, detail: carried?.detail });
  }
  return requirements;
}

/**
 * The certification chip lane assembles into `certificationRequirements` in
 * lane order. Carry-over is non-destructive like
 * {@link assembleSkillRequirements}: a same-name entry in
 * `initialPosting.certificationRequirements` donates its `issuer`/`url`/
 * `detail` (fields the form has no widget for — e.g. written over MCP).
 * Lookup is exact-name FIRST (stored uniqueness is verbatim-only), falling
 * back to normalized-name (`normalizeSkillTerm` — a chip respelling in
 * case/width must not silently drop the stored fields). `undefined`
 * sub-fields vanish in the caller's `prune`.
 */
function assembleCertificationRequirements(
  initialPosting: JobPosting,
  names: readonly string[],
): CertificationRequirement[] {
  return names.map((name) => {
    const key = normalizeSkillTerm(name);
    const carried =
      initialPosting.certificationRequirements?.find((requirement) => requirement.name === name) ??
      initialPosting.certificationRequirements?.find(
        (requirement) => normalizeSkillTerm(requirement.name) === key,
      );
    return { name, issuer: carried?.issuer, url: carried?.url, detail: carried?.detail };
  });
}

/**
 * The draft's four salary fields as the posting's `baseSalary` document —
 * shared by {@link assemblePosting} and the fit-count projection, so the
 * range the save stores and the range the count judges can never split.
 * Both bounds empty = no offer stated (`undefined`).
 */
function draftBaseSalary(
  draft: Pick<PostingDraft, "salaryCurrency" | "salaryUnit" | "salaryMin" | "salaryMax">,
): JobPosting["baseSalary"] {
  if (draft.salaryMin === "" && draft.salaryMax === "") return undefined;
  return {
    currency: draft.salaryCurrency,
    min: draft.salaryMin === "" ? undefined : Number(draft.salaryMin),
    max: draft.salaryMax === "" ? undefined : Number(draft.salaryMax),
    unit: draft.salaryUnit,
  };
}

/**
 * The draft's three location fields as the posting's location document —
 * shared by {@link assemblePosting} and the fit-count projection
 * ({@link fitCountLocationEntries}), so the location the save stores and the
 * location the count judges can never split. `storedRemote` is the initial
 * posting's `remote`: an unset office-frequency range preserves the stored
 * legacy value instead of inventing one.
 */
function draftLocationFragment(
  draft: Pick<
    PostingDraft,
    "jobLocations" | "officeFrequency" | "applicantLocationType" | "applicantCountries"
  >,
  storedRemote: JobPosting["remote"],
): Pick<JobPosting, "jobLocations" | "remote" | "applicantLocation"> {
  return {
    jobLocations: draft.jobLocations.length > 0 ? [...draft.jobLocations] : undefined,
    remote:
      draft.officeFrequency !== undefined
        ? officeFrequencyRangeToRemote(draft.officeFrequency)
        : storedRemote,
    applicantLocation:
      draft.applicantLocationType === "anywhere"
        ? { type: "anywhere" as const }
        : draft.applicantLocationType === "countries" && draft.applicantCountries.length > 0
          ? { type: "countries" as const, countries: [...draft.applicantCountries] }
          : undefined,
  };
}

/**
 * Three empty fields = no contact key at all. Anything typed assembles as
 * written (trimmed); the canonical parse decides — a note without a channel
 * is refused there and lands on the phone field, never guessed away here.
 */
function assembleContact(draft: PostingDraft): JobContact | undefined {
  const phone = draft.contactPhone.trim();
  const email = draft.contactEmail.trim();
  const note = draft.contactNote.trim();
  const hasNoContact = phone === "" && email === "" && note === "";
  if (hasNoContact) return undefined;
  return {
    ...(phone === "" ? {} : { phone }),
    ...(email === "" ? {} : { email }),
    ...(note === "" ? {} : { note }),
  };
}

/**
 * Assembles a save by spreading the initial posting, then overwriting managed
 * keys or pruning unset ones. Fields without widgets pass through unchanged,
 * preventing a save from silently destroying them.
 *
 * - The form edits only the address of `hiringOrganization`; the server
 *   overwrites its name with `viewerOrganizationName`.
 * - Set office frequency is stored and mirrored to remote for old readers.
 *   Without one, the stored `remote` stays.
 */
export function assemblePosting(initialPosting: JobPosting, draft: PostingDraft): JobPosting {
  const skillRequirements = assembleSkillRequirements(initialPosting, draft);
  const languageRequirements = assembleLanguageRequirements(
    initialPosting,
    draft.languageRequirements,
  );
  const certificationRequirements = assembleCertificationRequirements(
    initialPosting,
    draft.certifications,
  );
  const location = draftLocationFragment(draft, initialPosting.remote);
  // Flat `skills` = backward-compatible MIRROR (required ∪ preferred,
  // required first, order-preserving, exact-name deduped) — legacy readers
  // (RAG chunks, JSON-LD, old flat display) keep working, and rolling the
  // form back loses no data. The
  // mirror is the flat list's only writer now: every save re-derives it.
  const skillList = skillRequirements
    .map((requirement) => requirement.name)
    .filter((name, index, names) => names.indexOf(name) === index);
  const assembled = prune({
    ...initialPosting,
    title: draft.title,
    description: draft.description,
    occupations: draft.occupations.length > 0 ? draft.occupations : undefined,
    employmentType: draft.employmentType === "" ? undefined : draft.employmentType,
    sideJobAcceptance:
      draft.sideJobAcceptance === ""
        ? undefined
        : {
            available: draft.sideJobAcceptance === "true",
            ...(draft.sideJobAcceptanceDetail.trim() === ""
              ? {}
              : { detail: draft.sideJobAcceptanceDetail.trim() }),
          },
    // The name stays server-owned (overwritten from organization state on
    // save); the address is the one hiringOrganization key the form edits —
    // an emptied field prunes to absent, never to "".
    hiringOrganization: {
      ...initialPosting.hiringOrganization,
      address: draft.hiringOrganizationAddress.trim(),
    },
    contact: assembleContact(draft),
    // The list is the truth: an empty selection sends BOTH fields
    // absent (a stale stored single value can never resurrect a cleared
    // location), and the final canonicalizeJobLocations pass re-derives the
    // deprecated single mirror exactly as the write choke will store it.
    jobLocations: location.jobLocations,
    jobLocation: undefined,
    officeFrequency: draft.officeFrequency,
    remote: location.remote,
    applicantLocation: location.applicantLocation,
    baseSalary: draftBaseSalary(draft),
    skills: skillList.length > 0 ? skillList : undefined,
    skillRequirements: skillRequirements.length > 0 ? skillRequirements : undefined,
    languageRequirements: languageRequirements.length > 0 ? languageRequirements : undefined,
    certificationRequirements:
      certificationRequirements.length > 0 ? certificationRequirements : undefined,
    // Field-level carry-over: the widget owns only `minLevel`; a stored
    // `detail` (written over MCP) survives a level change and clears only
    // with the whole requirement.
    educationRequirement:
      draft.educationLevel === ""
        ? undefined
        : {
            minLevel: draft.educationLevel,
            detail: initialPosting.educationRequirement?.detail,
          },
    materialRequirements:
      draft.materials.length > 0 ? assembleMaterialRequirements(draft.materials) : undefined,
    laborConditions: assembleConditions(draft.conditions),
  }) as JobPosting;
  return canonicalizeJobLocations(assembled);
}

/**
 * People draft containing person IDs, matching `saveJobPeopleInput`; display
 * names come from option data.
 */
interface PeopleDraft {
  owners: readonly string[];
  interviewers: readonly string[];
}

function peopleDraft(people: JobPeople): PeopleDraft {
  return {
    owners: people.owners.map((person) => person.personId),
    interviewers: people.interviewers.map((person) => person.personId),
  };
}

/**
 * These two fields exclusively own raw-JPY to ten-thousand-yen conversion for
 * yearly JPY: divide for display and multiply for save. Non-multiples remain
 * visible as decimals and round-trip through rounding. Other currencies and
 * units remain raw numbers.
 */
function SalaryAmountField({
  label,
  manYen,
  value,
  onChange,
  testId,
  error,
}: {
  label: string;
  manYen: boolean;
  /** Stored-scale value string (JPY integer when JPY). */
  value: string;
  onChange: (next: string) => void;
  testId: string;
  error?: string;
}) {
  const display = !manYen || value === "" ? value : String(Number(value) / JPY_PER_MAN_YEN);
  return (
    <Field label={label} error={error} errorTestId={`${testId}-error`}>
      <Input
        type="number"
        value={display}
        onChange={(event) => {
          const raw = event.target.value;
          const storedValue =
            !manYen || raw === "" ? raw : String(Math.round(Number(raw) * JPY_PER_MAN_YEN));
          onChange(storedValue);
        }}
        invalid={error !== undefined}
        data-testid={testId}
      />
    </Field>
  );
}

/**
 * A pickable staff member: the `JobStaffPerson` seat plus the chip's
 * presigned display-raster URL (null = the initials chip). The loader
 * re-projects the member roster into this shape; the strict `JobStaffPerson`
 * contract itself carries no avatar.
 */
export interface PeopleOption extends JobStaffPerson {
  avatarUrl: string | null;
}

/**
 * Chip list plus add dropdown that scales to larger teams. A chip removed by
 * its × hands the focus the × held to the chip beside it — a last owner's
 * chip, which has no ×, included — and the last one to the add dropdown
 * (`chip-remove-focus.ts`).
 */
function PeoplePickRow({
  label,
  hint,
  selected,
  options,
  onChange,
  minOne = false,
  testId,
}: {
  label: string;
  hint: string;
  selected: readonly string[];
  options: readonly PeopleOption[];
  onChange: (next: readonly string[]) => void;
  /**
   * Prevents removing the final owner in the client; the choke point's nonempty
   * refusal remains authoritative.
   */
  minOne?: boolean;
  testId: string;
}) {
  const { t } = useTranslation("jobs");
  const optionOf = new Map(options.map((option) => [option.personId, option]));
  const addable = options.filter((option) => !selected.includes(option.personId));
  const addField = useRef<HTMLSelectElement>(null);
  const hintId = useId();
  return (
    <div data-testid={testId}>
      <span className={WIDGET_LABEL_CLASSES}>{label}</span>
      <span id={hintId} className="mb-2 block text-fg-muted text-sub">
        {hint}
      </span>
      {selected.length > 0 ? (
        <ul className="m-0 mb-2 flex list-none flex-wrap gap-2 p-0">
          {selected.map((personId, index) => {
            const removable = !(minOne && selected.length === 1);
            const option = optionOf.get(personId);
            const name = option?.name ?? personId;
            const remove: ChipRemoveProps = removable
              ? {
                  onRemove: () => onChange(selected.filter((kept) => kept !== personId)),
                  removeLabel: t("brief.people.remove", { name }),
                  removeTestId: `${testId}-remove-${index}`,
                  addField,
                }
              : {};
            return (
              <li key={personId} {...CHIP_SEAT_PROPS} className={CHIP_SEAT_CLASS}>
                {/* The name folds inside the chip; the avatar and the × keep their size (D-310; the × keeps its own, D-351). */}
                <Chip tier={2} wrap className="pl-1" {...remove}>
                  <PersonChipAvatar name={name} avatarUrl={option?.avatarUrl ?? null} />
                  <span className="wrap-anywhere" data-testid={`${testId}-name-${index}`}>
                    {name}
                  </span>
                </Chip>
              </li>
            );
          })}
        </ul>
      ) : null}
      {addable.length > 0 ? (
        <Select
          ref={addField}
          value=""
          onChange={(event) => {
            if (event.target.value !== "") onChange([...selected, event.target.value]);
          }}
          aria-label={t("brief.people.addLabel", { label })}
          aria-describedby={hintId}
          data-testid={`${testId}-add`}
        >
          <option value="">{t("brief.people.add")}</option>
          {addable.map((option) => (
            <option key={option.personId} value={option.personId}>
              {option.name}
            </option>
          ))}
        </Select>
      ) : null}
    </div>
  );
}

function isMalformedBound(bound: number | undefined) {
  return bound !== undefined && (!Number.isSafeInteger(bound) || bound < 0);
}

/**
 * The draft's salary condition as the ONE per-currency facet row the count
 * judges — {@link annualSalaryFacetRow}, the same conversion the room's
 * comparison table reads (MONTH ×12, HOUR drops the axis), over the same
 * assembled `baseSalary` the save stores. `undefined` = the axis is absent
 * from both the request and the counted-facets copy. On top of the schema
 * ruling, the free-typed draft gets a wire guard: a bound that is not a
 * non-negative safe integer (no decimals, no exponent-notation spellings),
 * an inverted min > max range (the mid-edit state while a bound is being
 * retyped), or a currency outside `/^[A-Z]{3}$/` drops the axis instead of
 * shooting the advisory display a request the codec would refuse as
 * malformed.
 */
function fitCountSalaryRow(
  draft: Pick<PostingDraft, "salaryCurrency" | "salaryUnit" | "salaryMin" | "salaryMax">,
): CandidateSalaryFacetRow | undefined {
  const row = annualSalaryFacetRow(draftBaseSalary(draft));
  if (row === undefined || !/^[A-Z]{3}$/.test(row.currency)) return undefined;
  for (const bound of [row.min, row.max]) {
    if (isMalformedBound(bound)) return undefined;
  }
  const isInvertedRange = row.min !== undefined && row.max !== undefined && row.min > row.max;
  if (isInvertedRange) return undefined;
  return row;
}

/**
 * The draft's location condition as the `desiredLocation` entry list the
 * count judges — {@link desiredLocationFacetEntries}, the same expansion the
 * room's comparison table reads (region → `[region, country]`, country →
 * `[country, ...its catalog regions]`, order-preserving, deduped), over the
 * same {@link draftLocationFragment} the save stores. The anywhere gate
 * mirrors `candidateSearchFacetsForPosting`: derived `remote="full"` ×
 * `applicantLocationType="anywhere"` frees the whole axis (`[]`), and so does
 * an undisclosed (empty) location list.
 */
function fitCountLocationEntries(
  draft: Pick<
    PostingDraft,
    "jobLocations" | "officeFrequency" | "applicantLocationType" | "applicantCountries"
  >,
  storedRemote?: JobPosting["remote"],
): string[] {
  const location = draftLocationFragment(draft, storedRemote);
  if (location.remote === "full" && location.applicantLocation?.type === "anywhere") return [];
  return desiredLocationFacetEntries(location);
}

/**
 * Maps a draft into the existing `/candidates/count` facets. Required skills
 * are all-of, location rides the {@link fitCountLocationEntries} expansion as
 * repeated `desiredLocation` parameters (the comparison table's projection —
 * a full-remote × anywhere draft drops the axis), and salary rides ONE
 * `desiredSalary` per-currency row token through
 * {@link fitCountSalaryRow} — every currency and MONTH offers count, only
 * HOUR (and guard-dropped drafts) leave the axis out. Occupation and
 * work arrangement are unsupported and must appear in neither parameters nor
 * copy. `storedRemote` is the initial posting's `remote` — the same
 * passthrough {@link assemblePosting} applies while the office-frequency
 * range is unset.
 */
export function fitCountSearch(
  draft: Pick<
    PostingDraft,
    | "skillsRequired"
    | "jobLocations"
    | "officeFrequency"
    | "applicantLocationType"
    | "applicantCountries"
    | "salaryCurrency"
    | "salaryUnit"
    | "salaryMin"
    | "salaryMax"
  >,
  storedRemote?: JobPosting["remote"],
): string {
  const params = new URLSearchParams();
  for (const name of draft.skillsRequired) params.append("skills", name);
  for (const entry of fitCountLocationEntries(draft, storedRemote)) {
    params.append("desiredLocation", entry);
  }
  const row = fitCountSalaryRow(draft);
  if (row !== undefined) params.append("desiredSalary", salaryFacetToken(row));
  return params.toString();
}

function isLiveFieldEmpty(entry: JobImportPublicFact, draft: PostingDraft) {
  return entry.field === "description"
    ? draft.description.trim() === ""
    : draft[entry.field].length === 0;
}

export function JobPostingEditor({
  initialPosting,
  version,
  result,
  jobId,
  published,
  initialPeople,
  initialAssigneeOnly = false,
  viewerPersonId,
  tellFilled,
  tellOrgLine = null,
  organizationName,
  companyIntro,
  memberOptions,
  importRail,
  importReview,
  onResolveImport,
  saveRail,
  saveHand,
  publishRail,
  suggestionCarry,
}: {
  initialPosting: JobPosting;
  /** `null` selects the new-posting create or create-and-publish intent. */
  version: number | null;
  result: SaveResult;
  /** `null` means a new posting with no tell destination. */
  jobId: string | null;
  published: boolean;
  initialPeople: JobPeople;
  /** Staff-side confidentiality flag (ADR-0149); a new posting starts false. */
  initialAssigneeOnly?: boolean;
  /** The session person — enables the assignee-only toggle only while the people draft includes them. */
  viewerPersonId: string;
  /** Number of the four tell fields completed, shown after publication. */
  tellFilled: number;
  /** The standing org-defaults inheritance line — `null` renders nothing. */
  tellOrgLine?: string | null;
  /** Sole source of hiring organization name, used only by checks and preview. */
  organizationName: string;
  /** Company introduction Markdown; empty removes the preview section. */
  companyIntro: string | null;
  /** Full-staff options for owners and interviewers, each with its chip avatar. */
  memberOptions: readonly PeopleOption[];
  /** Optional import rail, placed first in the consequence column. */
  importRail?: ReactNode;
  /**
   * The four-quadrant import review, rendered right under the rail. Public
   * facts show only while the live client field is still empty (never
   * surface a draft in an already-confirmed field).
   */
  importReview?: JobImportReview;
  /** Resolves Apply or Exclude independently of posting persistence. */
  onResolveImport?: (input: {
    sourceId: string;
    entryKey: string;
    resolution: ImportDraftResolution;
  }) => void;
  /**
   * The page save rail. When present, the existing-posting save dispatches
   * on it (fetcher — no navigation); the isNew create/create-publish legs
   * stay `useSubmit` navigations (redirect = document transition). Omitted
   * (job-new) = every write stays a navigation.
   */
  saveRail?: EditorSaveRail;
  /**
   * The page's memory of the pressed Save (`useRebuiltHand`): a save that
   * goes through rebuilds this editor, the hand with it, and the rebuilt hand
   * takes the focus the pressed one held.
   */
  saveHand?: {
    pressed: (hand: HTMLElement) => void;
    hand: (element: HTMLElement | null) => void;
    holds: boolean;
  };
  /**
   * The page publish rail: publish and unpublish dispatch on it
   * once confirmed — a fetcher post carrying the `_panel` marker, so the
   * route answers JSON, fires the completion toast and (for publish) lands
   * in the room itself. Route-owned for the same reason as the save rail:
   * publish saves first, and the version bump remounts this editor before
   * an editor-owned fetcher could read its answer. Omitted (job-new) =
   * publish stays the create-publish navigation.
   */
  publishRail?: EditorSaveRail;
  /**
   * The page's carry for the title's occupation suggestions. A save rebuilds
   * this editor, and the rebuilt one takes the answer the last one read when
   * it is for the same posting, language and title — so an unchanged title
   * is not read again and its row never leaves. Omitted (job-new): a save
   * there is a move to another page.
   */
  suggestionCarry?: TitleSuggestionCarry;
}) {
  const { t, i18n } = useTranslation("jobs");
  const locale = i18n.language;
  const [draft, setDraft] = useState<PostingDraft>(() => {
    const initial = postingDraft(initialPosting, (code) => languageName(code, locale));
    // Default to full-time only for a new manual posting. Existing and imported
    // unset values stay unset so no source value is invented.
    return version === null && initial.employmentType === ""
      ? { ...initial, employmentType: "FULL_TIME" }
      : initial;
  });
  const [people, setPeople] = useState<PeopleDraft>(() => peopleDraft(initialPeople));
  const [assigneeOnly, setAssigneeOnly] = useState(initialAssigneeOnly);
  // The unsaved mark: every edit moves one of the three controlled
  // states off the identity this mount seeded (typing, chip removal, a
  // rewrite's replace, an applied import — input event or not), so the
  // page's dirty registry hears the `posting` scope here. The brief route
  // closes it on a saved/published answer; outside a boundary (/jobs/new,
  // whose create is a navigation submit) nothing is marked.
  const dirtyState = useProfileDirtyState();
  const seeded = useRef({ draft, people, assigneeOnly });
  useEffect(() => {
    if (dirtyState === null) return;
    const seed = seeded.current;
    if (draft !== seed.draft || people !== seed.people || assigneeOnly !== seed.assigneeOnly) {
      dirtyState.markDirty("posting");
    }
  }, [draft, people, assigneeOnly, dirtyState]);
  // Live mirror of the choke's not_assignee standing (ADR-0149): the toggle
  // acts only for someone the CURRENT people draft keeps on the job. The
  // escheat-visible admin lands here disabled too — re-assigning staff is
  // their sanctioned recovery, never the toggle.
  const viewerAmongPeople = [...people.owners, ...people.interviewers].includes(viewerPersonId);
  const [previewing, setPreviewing] = useState(false);
  const submit = useSubmit();
  const navigation = useNavigation();

  const patch = (next: Partial<PostingDraft>) => setDraft((current) => ({ ...current, ...next }));
  const patchConditions = (next: Partial<ConditionsDraft>) =>
    setDraft((current) => ({ ...current, conditions: { ...current.conditions, ...next } }));
  const patchMaterial = (index: number, next: Partial<MaterialRowDraft>) =>
    setDraft((current) => ({
      ...current,
      materials: current.materials.map((row, at) => (at === index ? { ...row, ...next } : row)),
    }));
  const addMaterialRow = () =>
    setDraft((current) => ({ ...current, materials: [...current.materials, EMPTY_MATERIAL_ROW] }));
  const removeMaterialRow = (index: number) =>
    setDraft((current) => ({
      ...current,
      materials: current.materials.filter((_, at) => at !== index),
    }));
  const patchLanguageRow = (index: number, next: Partial<LanguageRowDraft>) =>
    setDraft((current) => ({
      ...current,
      languageRequirements: current.languageRequirements.map((row, at) =>
        at === index ? { ...row, ...next } : row,
      ),
    }));
  const addLanguageRow = () =>
    setDraft((current) => ({
      ...current,
      languageRequirements: [...current.languageRequirements, EMPTY_LANGUAGE_ROW],
    }));
  const removeLanguageRow = (index: number) =>
    setDraft((current) => ({
      ...current,
      languageRequirements: current.languageRequirements.filter((_, at) => at !== index),
    }));
  // Live duplicate mark (the schema's unique refine remains the save-side
  // guarantee): a settled code repeating an EARLIER row's flags the later row.
  const duplicateLanguageRow = (index: number): boolean => {
    const code = draft.languageRequirements[index]?.code;
    return (
      code !== undefined &&
      code !== "" &&
      draft.languageRequirements.some((other, at) => at < index && other.code === code)
    );
  };

  // Import material lives in the import review panel (never in-field chips).
  // Public facts and conflict takes change client form state only; the single
  // Save button owns posting persistence. Every choice resolves the tray
  // ledger independently.
  const descTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const descriptionId = useId();
  const publishHeadingId = useId();
  const insuranceHintId = useId();
  const officeHintId = useId();
  const descriptionErrorId = `${descriptionId}-error`;
  const resolveImport = (
    entry: { sourceId: string; entryKey: string },
    resolution: ImportDraftResolution,
  ) => onResolveImport?.({ sourceId: entry.sourceId, entryKey: entry.entryKey, resolution });
  // The chip lanes' duplicate guard: normalized-key membership across BOTH
  // lanes, matching the fold `assembleSkillRequirements` carries floors under
  // — a respelling in case/width is the same skill at the entrance.
  const isSkillDuplicate = (name: string) => {
    const key = normalizeSkillTerm(name);
    return [...draft.skillsRequired, ...draft.skillsPreferred].some(
      (held) => normalizeSkillTerm(held) === key,
    );
  };
  // The certification lane's duplicate guard: single-lane normalized-key
  // membership — the same fold `assembleCertificationRequirements` carries
  // the stored issuer/url/detail under.
  const isCertificationDuplicate = (name: string) => {
    const key = normalizeSkillTerm(name);
    return draft.certifications.some((held) => normalizeSkillTerm(held) === key);
  };
  /** Fill a lane, deduplicating across both skill lanes on the normalized key (SkillChipsField's stance). */
  const fillLane = (lane: "skillsRequired" | "skillsPreferred", names: readonly string[]) => {
    const other = lane === "skillsRequired" ? "skillsPreferred" : "skillsRequired";
    const additions = dedupeSkillAdditions([...draft[lane], ...draft[other]], names);
    patch({ [lane]: [...draft[lane], ...additions] } as Partial<PostingDraft>);
  };
  const applyPublicFact = (entry: JobImportPublicFact, focus: boolean) => {
    if (entry.field === "description") {
      patch({ description: entry.value });
      if (focus) descTextareaRef.current?.focus();
    } else {
      fillLane(entry.field, entry.value);
    }
    resolveImport(entry, "applied");
  };
  const takeConflict = (entry: JobImportConflict) => {
    if (entry.field === "description") {
      patch({ description: entry.draftValue });
    } else {
      // Replace the lane with the imported set, keeping the two lanes
      // disjoint on the `normalizeSkillTerm` key — in-batch fold duplicates
      // and fold respellings of the other lane's names both drop, the same
      // basis `fillLane` applies.
      const other = entry.field === "skillsRequired" ? "skillsPreferred" : "skillsRequired";
      patch({
        [entry.field]: dedupeSkillAdditions(draft[other], entry.draftValue),
      } as Partial<PostingDraft>);
    }
    resolveImport(entry, "applied");
  };
  // Never surface a public-fact draft in an already-confirmed live field; a
  // save re-judges it against the stored document (equal folds, different
  // stands as a conflict).
  const visibleReview =
    importReview === undefined
      ? undefined
      : {
          ...importReview,
          publicFacts: importReview.publicFacts.filter((entry) => isLiveFieldEmpty(entry, draft)),
        };

  const currencySelectOptions = useMemo(() => currencyOptions(t, locale), [t, locale]);
  const legacySalaryCurrency = legacyCurrencyLabel(
    t,
    locale,
    currencySelectOptions,
    draft.salaryCurrency,
  );
  const { conditions } = draft;
  const manYen = draft.salaryCurrency === "JPY" && draft.salaryUnit === "YEAR";

  // Use the same pure schema readiness function as the server. This display is
  // advisory; the publish choke point remains the statutory gate.
  const assembled = useMemo(() => {
    const document = assemblePosting(initialPosting, draft);
    // Preview and readiness should reflect the server-written organization
    // name, so apply the same overwrite to the assembled draft.
    return {
      ...document,
      hiringOrganization: { ...document.hiringOrganization, name: organizationName },
    };
  }, [initialPosting, draft, organizationName]);
  // Pruning a new blank draft removes the description key, while readiness
  // assumes an already-parsed document. Restore an empty string only for this
  // advisory rail. The real server gate runs after canonical Zod parsing.
  const readiness = useMemo(
    () => jobPostingPublishReadiness({ ...assembled, description: assembled.description ?? "" }),
    [assembled],
  );
  const itemLabels = publishItemLabels(t);
  const unmetLabels = readiness.items
    .filter((item) => !item.met)
    .map((item) => itemLabels[item.id]);

  // Count only draft fields supported by `/candidates/count`: all required
  // skills, location, and the annualized salary row (every currency, MONTH
  // ×12 — only HOUR drops the axis). Omit unsupported occupation and
  // work-arrangement claims from both criteria and notes.
  const countFetcher = useFetcher<{ count: number } | ReadFailed>();
  const facetSearch = useMemo(
    () => fitCountSearch(draft, initialPosting.remote),
    [draft, initialPosting.remote],
  );
  const loadCount = useRef(countFetcher.load);
  loadCount.current = countFetcher.load;
  const latestCount = useRef(countFetcher.data);
  latestCount.current = countFetcher.data;
  /**
   * The criteria the fetcher's read was last made for, and the answer that
   * stood on the fetcher when it was made. Every later answer — that read's
   * own, and each re-read of it the router makes — is another object, so an
   * answer is these criteria's exactly when it is not that one. Nothing is
   * taken from the fetcher's state, which the router publishes a pass late.
   */
  const counted = useRef<{ search: string; over: unknown } | null>(null);
  useEffect(() => {
    counted.current = { search: facetSearch, over: latestCount.current };
    void loadCount.current(`/candidates/count?${facetSearch}`);
  }, [facetSearch]);
  // The count's read can fail without the page going anywhere (D-295): the
  // card then says so where the number goes, with the one hand that reads
  // again — the title and the description never re-read it by themselves.
  // A number counted for other criteria is not kept: the note under it
  // speaks of the criteria as they are now. `pressedFailure` is the
  // fetcher's failed answer the hand was pressed over; the press is over
  // when another answer takes its place.
  //
  // A re-read the page's clock started counts the same criteria again, so
  // the number on show and the note under it still agree: when that read
  // fails the number stays and nothing is said (`heardReadFailure`). The
  // number kept is the one that arrived for the criteria as they are now.
  //
  // While the answer on the fetcher is still an earlier criteria's — the
  // read for these is on its way — the card stays as it was drawn last.
  const countData = countFetcher.data;
  const isCountOfCriteria =
    counted.current !== null &&
    counted.current.search === facetSearch &&
    countData !== counted.current.over;
  const countShown = useRef<{
    failure: ReadFailed | null;
    count: number | undefined;
    arrived: { search: string; count: number } | null;
    pressedOver: unknown;
    pressAnswer: unknown;
  }>({
    failure: null,
    count: undefined,
    arrived: null,
    pressedOver: NO_COUNT_ANSWER,
    pressAnswer: NO_COUNT_ANSWER,
  });
  if (isCountOfCriteria) {
    const shown = countShown.current;
    if (shown.pressedOver !== NO_COUNT_ANSWER && countData !== shown.pressedOver) {
      shown.pressAnswer = countData;
      shown.pressedOver = NO_COUNT_ANSWER;
    }
    if (countData !== undefined && !isReadFailed(countData)) {
      shown.arrived = { search: facetSearch, count: countData.count };
    }
    const kept = shown.arrived?.search === facetSearch ? shown.arrived.count : undefined;
    shown.failure = heardReadFailure(countData, {
      spoken: shown.failure,
      hasContent: kept !== undefined,
      pressed: countData === shown.pressAnswer,
    });
    shown.count = shown.failure === null ? kept : undefined;
  }
  const countFailure = countShown.current.failure;
  const count = countShown.current.count;
  const [pressedFailure, setPressedFailure] = useState<ReadFailed | null>(null);
  const countRetrying = pressedFailure !== null && countData === pressedFailure;
  const countRetry = useRef<HTMLButtonElement>(null);
  const countLine = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (pressedFailure === null || countData === pressedFailure) return;
    setPressedFailure(null);
    // The pressed hand kept the focus while it spun (`Button`), and is gone
    // once the number arrived: the focus fell back to the page. It goes to the number that took the hand's
    // place, or stays on the hand that is offered again; a focus the person
    // moved to another control is left alone.
    const next = isReadFailed(countData) ? countRetry.current : countLine.current;
    const focused = document.activeElement;
    if (focused === null || focused === countRetry.current || focused.contains(next)) {
      next?.focus();
    }
  }, [countData, pressedFailure]);
  // The location and salary chips light exactly when the projection produced
  // entries/a row — the request and the copy can never disagree over whether
  // an axis counted (a full-remote × anywhere draft darkens location).
  const countedSkillsFacet =
    draft.skillsRequired.length > 0 ? t("brief.fit.facetSkills") : undefined;
  const countedFacets = [
    countedSkillsFacet,
    fitCountLocationEntries(draft, initialPosting.remote).length > 0
      ? t("brief.fit.facetLocation")
      : undefined,
    fitCountSalaryRow(draft) !== undefined ? t("brief.fit.facetSalary") : undefined,
  ].filter((facet): facet is string => facet !== undefined);

  // Title-derived occupation suggestions: the trimmed draft title,
  // debounced like the typeahead, read through the staff-only resource; the
  // reply echoes the title it answered, so a reply for an earlier title is
  // simply not this title's row (stale replies are dropped, nothing is kept
  // per keystroke). Only a pressed candidate enters the draft — the row is
  // never part of the posting, the payload, or any record.
  //
  // The title is the only thing that starts this read: the route sits out
  // the page's re-reads, and a title that already has its answer is not
  // asked again. That answer is this editor's own, or — in an editor a save
  // just rebuilt — the one the page carried over for this posting, language
  // and title. A read this editor sent for another title is still the last
  // word on the wire, so the title is asked again over it: its reply would
  // otherwise land after the title went back and leave the row empty.
  const suggestionsFetcher = useFetcher<TitleSuggestions | ReadFailed>();
  const suggestionTitle = draft.title.trim();
  const [carriedSuggestions] = useState(() =>
    jobId === null ? undefined : suggestionCarry?.held({ jobId, locale, title: suggestionTitle }),
  );
  const suggested = suggestionsFetcher.data ?? carriedSuggestions;
  const loadSuggestions = useRef(suggestionsFetcher.load);
  loadSuggestions.current = suggestionsFetcher.load;
  const heldSuggestions = useRef(suggested);
  heldSuggestions.current = suggested;
  /** The title of the last read this editor sent; `null` before its first. */
  const askedTitle = useRef<string | null>(null);
  useEffect(() => {
    if (suggestionTitle === "") return;
    const timer = setTimeout(() => {
      if (
        answersTitle(heldSuggestions.current, suggestionTitle) &&
        (askedTitle.current === null || askedTitle.current === suggestionTitle)
      ) {
        return;
      }
      askedTitle.current = suggestionTitle;
      void loadSuggestions.current(
        `/api/occupation-suggestions?title=${encodeURIComponent(suggestionTitle)}`,
      );
    }, OCCUPATION_SUGGESTION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [suggestionTitle]);
  // What this editor read is what the next one may take: the page keeps the
  // answer, and a read that failed leaves it nothing to take.
  const readSuggestions = suggestionsFetcher.data;
  useEffect(() => {
    if (jobId === null || suggestionCarry === undefined || readSuggestions === undefined) return;
    suggestionCarry.keep(
      { jobId, locale },
      isReadFailed(readSuggestions) ? undefined : readSuggestions,
    );
  }, [readSuggestions, suggestionCarry, jobId, locale]);
  // The combobox takes references, and a pressed candidate is stacked into
  // the value as is: the projection drops the hit's `exact`, which the
  // strict save schema would refuse as an extra key. A read that never
  // reached its answer is no row and no word (D-295): the row is absent for
  // a title nothing matches too, so its absence claims nothing.
  const occupationSuggestions =
    suggestionTitle !== "" && answersTitle(suggested, suggestionTitle)
      ? suggested.hits.map(({ id, name }) => ({ id, name }))
      : [];

  // Send `_panel` to receive JSON without navigation. A redirect would discard the
  // unsaved draft. Serialize saves and publication changes so the responses cannot race.
  const saveBusy = saveRail?.busy ?? false;
  const publishBusy = publishRail?.busy ?? false;
  const busy = navigation.state !== "idle" || saveBusy || publishBusy;
  // The in-flight face (§8, D-253) of the three rail hands: while any write
  // runs every hand is disabled (`busy` above) and the ONE hand whose send
  // it is wears `busy` — the save button itself, or the publish/unpublish
  // trigger its folded question returned to. Which hand was pressed is
  // remembered from its rail's acceptance and forgotten once both rails
  // idle, so the navigation leg (a new posting's create, the room landing
  // after a publish) never spins a hand, and the Banner's resend — nobody's
  // press — spins only the Banner's own hand (D-360). The two rails disable
  // each other in flight, so the remembered hand is always the busy rail's.
  const { pressed, press } = usePressedHand(saveBusy || publishBusy);
  const isNew = version === null;
  // The one armed publish-state confirmation (D-197): publish and unpublish
  // never render together, so the card holds at most one armed face.
  const [armedPublishState, setArmedPublishState] = useState<"publish" | "unpublish" | null>(null);
  // Fetchers retain data after completion. Clear other operations' results on a new write
  // so stale feedback cannot describe the new request.
  const dismissedPublishStateData = useRef<SaveResult>(undefined);
  const dismissedSaveData = useRef<SaveResult>(undefined);
  const saveRailData = saveRail?.data;
  const publishRailData = publishRail?.data;
  useEffect(() => {
    if (navigation.state !== "idle" || saveBusy) {
      dismissedPublishStateData.current = publishRailData;
    }
  }, [navigation.state, saveBusy, publishRailData]);
  useEffect(() => {
    if (navigation.state !== "idle" || publishBusy) {
      dismissedSaveData.current = saveRailData;
    }
  }, [navigation.state, publishBusy, saveRailData]);
  const publishStateData =
    publishRailData !== undefined && publishRailData !== dismissedPublishStateData.current
      ? publishRailData
      : undefined;
  const saveData =
    saveRailData !== undefined && saveRailData !== dismissedSaveData.current
      ? saveRailData
      : undefined;
  // Only the ERROR shapes join the Banner rail (the candidate-detail
  // `fetcherError ?? actionError` shape; the 422 body is a non-`{error}` form).
  const publishStateError =
    publishStateData !== undefined &&
    ("error" in publishStateData || "unmetItems" in publishStateData)
      ? publishStateData
      : undefined;
  const saveError = saveData !== undefined && !("ok" in saveData) ? saveData : undefined;
  const shownResult =
    saveError ??
    publishStateError ??
    ((saveData !== undefined && "ok" in saveData) ||
    (publishStateData !== undefined && "ok" in publishStateData)
      ? undefined
      : result);

  const drawnErrorTargets = new Set<JobPostingErrorTarget>([
    "title",
    "description",
    "baseSalary",
    "salaryCurrency",
    "salaryMin",
    "salaryMax",
    "salaryUnit",
    "placeOfWork",
    "placeOfWorkChangeScope",
    "workScopeChange",
    "contractType",
    "probation",
    "workingHours",
    "socialInsurance",
    "smokingMeasures",
  ]);
  drawnErrorTargets.add("occupations");
  drawnErrorTargets.add("employmentType");
  drawnErrorTargets.add("sideJobAcceptance");
  drawnErrorTargets.add("hiringOrganizationAddress");
  drawnErrorTargets.add("contactPhone");
  drawnErrorTargets.add("contactEmail");
  drawnErrorTargets.add("contactNote");
  drawnErrorTargets.add("jobLocation");
  drawnErrorTargets.add("officeFrequency");
  drawnErrorTargets.add("applicantLocation");
  drawnErrorTargets.add("skills");
  drawnErrorTargets.add("languageRequirements");
  drawnErrorTargets.add("educationRequirement");
  drawnErrorTargets.add("certificationRequirements");
  drawnErrorTargets.add("materials");
  if (conditions.contractType === "fixed_term") {
    drawnErrorTargets.add("contractEndDate");
    drawnErrorTargets.add("renewalCriteria");
  }
  if (conditions.probation === "exists") drawnErrorTargets.add("probationDetail");
  if (conditions.hasWorkingHours) {
    drawnErrorTargets.add("workStart");
    drawnErrorTargets.add("workEnd");
    drawnErrorTargets.add("breakMinutes");
    drawnErrorTargets.add("overtime");
    drawnErrorTargets.add("holidays");
  }
  if (conditions.smokingMeasures !== "") drawnErrorTargets.add("smokingNote");
  const rawFieldErrors =
    shownResult !== undefined && "fieldErrors" in shownResult ? shownResult.fieldErrors : [];
  const splitErrors = splitJobPostingFieldErrors(rawFieldErrors, drawnErrorTargets);
  const fieldErrorOf = splitErrors.fieldErrorOf;
  // The summary names EVERY refusal — the ones placed inline too (D-215):
  // the summary is the list, the field is the place. Its identity follows
  // the response, so the summary takes focus once per arrival.
  const summaryItems = useMemo(
    () => jobPostingErrorSummaryItems(rawFieldErrors, (key) => t(key)),
    [rawFieldErrors, t],
  );
  // Material errors render on their own row (the whole-list refusals — empty
  // list, duplicate document — sit on the bare array path and use the shared
  // inline slot via fieldErrorOf). splitJobPostingFieldErrors keeps ONE
  // message per target; row precision needs the raw list's index segment.
  const materialRowErrorOf = (index: number): string | undefined =>
    rawFieldErrors.find((fieldError) => {
      const [head, at] = fieldError.path.split(".");
      return head === "materialRequirements" && at === String(index);
    })?.message;
  const materialListError = rawFieldErrors.find(
    (fieldError) => fieldError.path === "materialRequirements",
  )?.message;

  function payload(intent: string): FormData {
    const formData = new FormData();
    formData.set("intent", intent);
    formData.set("posting", JSON.stringify(assemblePosting(initialPosting, draft)));
    formData.set("people", JSON.stringify(people));
    formData.set("assigneeOnly", String(assigneeOnly));
    if (version !== null) formData.set("expectedVersion", String(version));
    return formData;
  }

  // An existing posting's save rides the page rail (fetcher — completion
  // toast, no navigation); the isNew create legs stay navigations because
  // their success is a redirect to the new URL (a document transition).
  const onSave = (event: { currentTarget: HTMLElement }) => {
    if (!isNew && saveRail !== undefined) {
      if (saveRail.submitPayload(payload("save"))) {
        press("save");
        saveHand?.pressed(event.currentTarget);
      }
      return;
    }
    void submit(payload(isNew ? "create" : "save"), { method: "post" });
  };
  // The confirmed publish rides the rail (toast + the room landing are the
  // route's); a new posting's create-publish stays the navigation whose
  // redirect is the document transition. An accepted dispatch disarms the
  // confirmation; an ignored one (a write in flight) keeps the question.
  const onPublish = () => {
    if (isNew || publishRail === undefined) {
      void submit(payload(isNew ? "create-publish" : "publish"), { method: "post" });
      setArmedPublishState(null);
      return;
    }
    const formData = payload("publish");
    formData.set("_panel", "1");
    if (publishRail.submitPayload(formData)) {
      setArmedPublishState(null);
      press("publish");
    }
  };
  const onUnpublish = () => {
    if (publishRail === undefined) return;
    const formData = new FormData();
    formData.set("intent", "unpublish");
    if (version !== null) formData.set("expectedVersion", String(version));
    formData.set("_panel", "1");
    if (publishRail.submitPayload(formData)) {
      setArmedPublishState(null);
      press("unpublish");
    }
  };

  const isSavedPosting = jobId !== null;
  const form = (
    <div className="flex flex-col gap-4">
      <fieldset className={SECTION_CLASSES} data-testid="section-basics">
        <legend className={LEGEND_CLASSES}>{t("editor.section.basics")}</legend>
        <EditorField
          label={t("editor.field.title")}
          value={draft.title}
          onChange={(title) => patch({ title })}
          testId="posting-title"
          required
          error={fieldErrorOf("title")}
        />
        <div>
          <span className={WIDGET_LABEL_CLASSES}>{t("editor.field.occupations")}</span>
          <OccupationCombobox
            value={draft.occupations}
            onChange={(next) => patch({ occupations: next })}
            maxSelected={JOB_OCCUPATIONS_CEILING}
            ceilingNote={t("editor.occupationsCeilingNote")}
            suggestions={occupationSuggestions}
            suggestionsLabel={t("editor.occupationSuggestionsLabel")}
            data-testid="posting-occupations"
          />
          <InlineFieldError message={fieldErrorOf("occupations")} testId="posting-occupations" />
        </div>
        <div>
          {/*
           * A flex row like Field's label row: the word boundary before the
           * badge stays in the name while flex layout drops the whitespace
           * node, so the badge keeps its own margin and the geometry is the
           * span label's.
           */}
          <label
            htmlFor={descriptionId}
            className="mb-1 flex items-baseline text-meta text-fg-muted"
          >
            {t("editor.field.description")}
            <RequiredBadge />
          </label>
          {/*
           * Description uses Markdown write/preview plus four fixed section
           * insertions. Do not invent structured fields or arbitrary section names.
           */}
          <MdEditor
            value={draft.description}
            onChange={(description) => patch({ description })}
            rows={12}
            id={descriptionId}
            aria-describedby={
              fieldErrorOf("description") === undefined ? undefined : descriptionErrorId
            }
            sections={[
              t("brief.sections.business"),
              t("brief.sections.team"),
              t("brief.sections.process"),
              t("brief.sections.benefits"),
            ]}
            textareaRef={descTextareaRef}
            invalid={fieldErrorOf("description") !== undefined}
          />
          <InlineFieldError
            message={fieldErrorOf("description")}
            testId="posting-description"
            id={descriptionErrorId}
          />
          {/*
           * Rewrite supports instructions, replacement, and undo to the prior
           * value through this job's brief action. New postings have no action
           * target yet, so do not expose rewrite while `jobId` is null.
           */}
          {isSavedPosting ? (
            <div className="mt-2">
              <RewriteHands
                field="job.description"
                value={draft.description}
                onReplace={(description) => patch({ description })}
                action={`/jobs/${jobId}/brief`}
                testId="posting-description-rewrite"
              />
            </div>
          ) : null}
        </div>
        <Field
          label={t("editor.field.employmentType")}
          error={fieldErrorOf("employmentType")}
          errorTestId="posting-employment-type-error"
        >
          <Select
            value={draft.employmentType}
            onChange={(event) =>
              patch({ employmentType: event.target.value as "" | EmploymentType })
            }
            invalid={fieldErrorOf("employmentType") !== undefined}
            data-testid="posting-employment-type"
          >
            <option value="">{t("editor.unset")}</option>
            {employmentTypeOptions(t).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t("editor.field.sideJobAcceptance")}
          error={fieldErrorOf("sideJobAcceptance")}
          errorTestId="posting-side-job-acceptance-error"
        >
          <Select
            value={draft.sideJobAcceptance}
            onChange={(event) =>
              patch({ sideJobAcceptance: event.target.value as "" | "true" | "false" })
            }
            invalid={fieldErrorOf("sideJobAcceptance") !== undefined}
            data-testid="posting-side-job-acceptance"
          >
            <option value="">{t("editor.unset")}</option>
            <option value="true">{t("editor.sideJobAcceptance.accept")}</option>
            <option value="false">{t("editor.sideJobAcceptance.decline")}</option>
          </Select>
          {draft.sideJobAcceptance !== "" ? (
            <Input
              className="mt-2"
              value={draft.sideJobAcceptanceDetail}
              onChange={(event) => patch({ sideJobAcceptanceDetail: event.target.value })}
              placeholder={t("editor.sideJobAcceptance.detailPlaceholder")}
              aria-label={t("editor.sideJobAcceptance.detailLabel")}
              data-testid="posting-side-job-acceptance-detail"
            />
          ) : null}
        </Field>
      </fieldset>

      {/* The recruiting entity: the name is server-owned and
        shown as it will publish; the address is the one editable key — an
        external-publication readiness item, never a market publish item. */}
      <fieldset className={SECTION_CLASSES} data-testid="section-hiring-organization">
        <legend className={LEGEND_CLASSES}>{t("editor.section.hiringOrganization")}</legend>
        <p className="m-0 text-fg text-body" data-testid="posting-hiring-organization-name">
          {organizationName}
        </p>
        <p className="m-0 text-fg-muted text-sub">{t("editor.hiringOrganization.nameHint")}</p>
        <Field
          label={t("editor.field.hiringOrganizationAddress")}
          hint={
            draft.hiringOrganizationAddress.trim() === ""
              ? t("editor.hiringOrganization.addressHint")
              : undefined
          }
          error={fieldErrorOf("hiringOrganizationAddress")}
          errorTestId="posting-hiring-organization-address-error"
        >
          <Input
            id="posting-hiring-organization-address"
            value={draft.hiringOrganizationAddress}
            onChange={(event) => patch({ hiringOrganizationAddress: event.target.value })}
            placeholder={t("editor.hiringOrganization.addressPlaceholder")}
            autoComplete="off"
            invalid={fieldErrorOf("hiringOrganizationAddress") !== undefined}
            data-testid="posting-hiring-organization-address"
          />
        </Field>
      </fieldset>
      <fieldset className={SECTION_CLASSES} data-testid="section-contact">
        <legend className={LEGEND_CLASSES}>{t("editor.section.contact")}</legend>
        <p className="m-0 text-fg-muted text-sub">{t("editor.contact.hint")}</p>
        <EditorField
          label={t("editor.field.contactPhone")}
          value={draft.contactPhone}
          onChange={(contactPhone) => patch({ contactPhone })}
          testId="posting-contact-phone"
          type="tel"
          error={fieldErrorOf("contactPhone")}
        />
        <EditorField
          label={t("editor.field.contactEmail")}
          value={draft.contactEmail}
          onChange={(contactEmail) => patch({ contactEmail })}
          testId="posting-contact-email"
          error={fieldErrorOf("contactEmail")}
        />
        <EditorField
          label={t("editor.field.contactNote")}
          value={draft.contactNote}
          onChange={(contactNote) => patch({ contactNote })}
          testId="posting-contact-note"
          error={fieldErrorOf("contactNote")}
        />
      </fieldset>

      <fieldset className={SECTION_CLASSES} data-testid="section-location">
        <legend className={LEGEND_CLASSES}>{t("editor.section.location")}</legend>
        <Field
          label={t("editor.field.jobLocation")}
          error={fieldErrorOf("jobLocation")}
          errorTestId="posting-job-location-error"
        >
          {/*
           * The candidate-side mixed-list picker, reused verbatim:
           * multiple sites and whole-country entries in one insertion-ordered
           * list; withLocationPreference owns uniqueness and country
           * absorption. An uncurated country still adds as a whole country.
           */}
          <LocationPicker
            granularity="region"
            value={draft.jobLocations}
            onChange={(jobLocations) => patch({ jobLocations })}
            initialCountry={initialLocationCountry(initialPosting)}
            defaultCountry={initialLocationCountry(initialPosting)}
            data-testid="posting-job-locations"
          />
        </Field>
        <div>
          {/*
           * A six-level office-frequency range replaces the three-value remote
           * selector. Assembly owns the remote mirror; the UI does not expose it.
           */}
          <span className={WIDGET_LABEL_CLASSES}>{t("brief.officeFrequencyLabel")}</span>
          <span id={officeHintId} className="mb-1 block text-fg-muted text-sub">
            {t("brief.officeFrequencyHint")}
          </span>
          <OfficeFrequencyRange
            aria-describedby={officeHintId}
            value={draft.officeFrequency}
            onChange={(officeFrequency) => patch({ officeFrequency })}
            data-testid="posting-office-frequency"
          />
          <InlineFieldError
            message={fieldErrorOf("officeFrequency")}
            testId="posting-office-frequency"
          />
        </div>
        <div className="flex flex-col gap-2">
          <Field label={t("editor.field.applicantLocation")}>
            <Select
              value={draft.applicantLocationType}
              onChange={(event) =>
                patch({
                  applicantLocationType: event.target
                    .value as PostingDraft["applicantLocationType"],
                })
              }
              invalid={fieldErrorOf("applicantLocation") !== undefined}
              data-testid="posting-applicant-location"
            >
              <option value="">{t("editor.unset")}</option>
              <option value="anywhere">{t("editor.applicantLocation.anywhere")}</option>
              <option value="countries">{t("editor.applicantLocation.countries")}</option>
            </Select>
          </Field>
          {draft.applicantLocationType === "countries" ? (
            <LocationPicker
              granularity="country"
              value={draft.applicantCountries}
              onChange={(applicantCountries) => patch({ applicantCountries })}
              data-testid="posting-applicant-countries"
            />
          ) : null}
          <InlineFieldError
            message={fieldErrorOf("applicantLocation")}
            testId="posting-applicant-location"
          />
        </div>
        <EditorField
          label={t("editor.field.placeOfWork")}
          value={conditions.placeOfWork}
          onChange={(placeOfWork) => patchConditions({ placeOfWork })}
          testId="posting-place-of-work"
          error={fieldErrorOf("placeOfWork")}
        />
        <EditorField
          label={t("editor.field.placeOfWorkChangeScope")}
          value={conditions.placeOfWorkChangeScope}
          onChange={(placeOfWorkChangeScope) => patchConditions({ placeOfWorkChangeScope })}
          testId="posting-place-of-work-change-scope"
          error={fieldErrorOf("placeOfWorkChangeScope")}
        />
        <EditorField
          label={t("editor.field.workScopeChange")}
          value={conditions.workScopeChange}
          onChange={(workScopeChange) => patchConditions({ workScopeChange })}
          testId="posting-work-scope-change"
          error={fieldErrorOf("workScopeChange")}
        />
      </fieldset>

      <fieldset className={SECTION_CLASSES} data-testid="section-salary">
        <legend className={LEGEND_CLASSES}>{t("editor.section.salary")}</legend>
        <InlineFieldError message={fieldErrorOf("baseSalary")} testId="posting-salary" />
        {manYen ? (
          // Yearly JPY requires at least one bound. This widget alone adapts raw
          // yen to ten-thousand-yen display while preserving stored integers.
          <p className="m-0 text-fg-muted text-meta" data-testid="posting-salary-man-yen-note">
            {t("brief.salaryManYen")}
          </p>
        ) : null}
        <Field
          label={t("editor.field.salaryCurrency")}
          error={fieldErrorOf("salaryCurrency")}
          errorTestId="posting-salary-currency-error"
        >
          <Select
            value={draft.salaryCurrency}
            onChange={(event) => patch({ salaryCurrency: event.target.value })}
            invalid={fieldErrorOf("salaryCurrency") !== undefined}
            data-testid="posting-salary-currency"
          >
            {/* Display compat for a stored out-of-market currency. */}
            {legacySalaryCurrency === undefined ? null : (
              <option value={draft.salaryCurrency}>{legacySalaryCurrency}</option>
            )}
            {currencySelectOptions.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <SalaryAmountField
          label={t("editor.field.salaryMin")}
          manYen={manYen}
          value={draft.salaryMin}
          onChange={(salaryMin) => patch({ salaryMin })}
          testId="posting-salary-min"
          error={fieldErrorOf("salaryMin")}
        />
        <SalaryAmountField
          label={t("editor.field.salaryMax")}
          manYen={manYen}
          value={draft.salaryMax}
          onChange={(salaryMax) => patch({ salaryMax })}
          testId="posting-salary-max"
          error={fieldErrorOf("salaryMax")}
        />
        <Field
          label={t("editor.field.salaryUnit")}
          error={fieldErrorOf("salaryUnit")}
          errorTestId="posting-salary-unit-error"
        >
          <Select
            value={draft.salaryUnit}
            onChange={(event) => patch({ salaryUnit: event.target.value as SalaryRange["unit"] })}
            invalid={fieldErrorOf("salaryUnit") !== undefined}
            data-testid="posting-salary-unit"
          >
            {salaryUnitOptions(t).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
      </fieldset>

      <fieldset className={SECTION_CLASSES} data-testid="section-skills">
        <legend className={LEGEND_CLASSES}>{t("brief.section.skills")}</legend>
        <InlineFieldError message={fieldErrorOf("skills")} testId="posting-skills" />
        <SkillChipsField
          label={t("editor.field.skillsRequired")}
          values={draft.skillsRequired}
          onChange={(skillsRequired) => patch({ skillsRequired })}
          isDuplicate={isSkillDuplicate}
          testId="posting-skills-required"
        />
        <SkillChipsField
          label={t("editor.field.skillsPreferred")}
          values={draft.skillsPreferred}
          onChange={(skillsPreferred) => patch({ skillsPreferred })}
          isDuplicate={isSkillDuplicate}
          testId="posting-skills-preferred"
        />
      </fieldset>

      <fieldset className={SECTION_CLASSES} data-testid="section-requirements">
        <legend className={LEGEND_CLASSES}>{t("editor.section.requirements")}</legend>
        <div>
          <span className={WIDGET_LABEL_CLASSES}>{t("editor.requirements.language.label")}</span>
          <InlineFieldError
            message={fieldErrorOf("languageRequirements")}
            testId="posting-language-requirements"
          />
          {draft.languageRequirements.length > 0 ? (
            <ul
              className="m-0 mb-3 flex list-none flex-col p-0"
              data-testid="posting-language-requirements"
            >
              {draft.languageRequirements.map((row, index) => {
                const duplicate = duplicateLanguageRow(index);
                return (
                  <li
                    // biome-ignore lint/suspicious/noArrayIndexKey: rows carry no natural identity while unsettled (codes may repeat mid-edit); position is the id.
                    key={index}
                    className={ROW_CLASSES}
                    data-testid={`posting-language-row-${index}`}
                  >
                    {/* Field-less on purpose: the combobox listbox must not
                        live inside a <label> (the profile-editor stance). */}
                    <div>
                      <span className={WIDGET_LABEL_CLASSES}>
                        {t("editor.requirements.language.languageLabel")}
                      </span>
                      <LanguageCombobox
                        value={row.text}
                        onValueChange={(text) =>
                          // Typing invalidates the settled pick; a code is
                          // required for the row to assemble.
                          patchLanguageRow(index, { text, code: "" })
                        }
                        onPick={(code, label) => patchLanguageRow(index, { code, text: label })}
                        invalid={duplicate}
                        ariaLabel={t("editor.requirements.language.languageLabel")}
                        inputClassName="h-control"
                        data-testid={`posting-language-code-${index}`}
                      />
                      {duplicate ? (
                        <span
                          role="alert"
                          className="mt-1 block text-error-text text-sub"
                          data-testid={`posting-language-duplicate-${index}`}
                        >
                          {t("editor.requirements.language.duplicate")}
                        </span>
                      ) : null}
                    </div>
                    <Field
                      label={t("editor.requirements.language.levelLabel")}
                      hint={row.level === "" ? undefined : languageLevelHints(t)[row.level]}
                    >
                      <Select
                        value={row.level}
                        onChange={(event) =>
                          patchLanguageRow(index, {
                            level: event.target.value as LanguageLevel | "",
                          })
                        }
                        data-testid={`posting-language-level-${index}`}
                      >
                        {/* Blank placeholder, deliberately NOT a labeled unset
                            choice: an unleveled row simply never assembles —
                            the level states the floor, never the disclosure. */}
                        <option value="" disabled hidden />
                        {[...LANGUAGE_LEVELS].reverse().map((level) => (
                          <option key={level} value={level}>
                            {languageLevelLabels(t)[level]}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <div className="mt-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => removeLanguageRow(index)}
                        data-testid={`posting-language-remove-${index}`}
                      >
                        {t("editor.requirements.language.remove")}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
          <div>
            <Button
              type="button"
              variant="outline"
              onClick={addLanguageRow}
              data-testid="posting-language-add"
            >
              {t("editor.requirements.language.add")}
            </Button>
          </div>
        </div>
        <Field
          label={t("editor.requirements.education.label")}
          hint={
            draft.educationLevel === "" ? undefined : educationLevelHints(t)[draft.educationLevel]
          }
          error={fieldErrorOf("educationRequirement")}
          errorTestId="posting-education-level-error"
        >
          <Select
            value={draft.educationLevel}
            onChange={(event) =>
              patch({ educationLevel: event.target.value as EducationLevel | "" })
            }
            invalid={fieldErrorOf("educationRequirement") !== undefined}
            data-testid="posting-education-level"
          >
            <option value="">{t("editor.unset")}</option>
            {EDUCATION_LEVELS.map((level) => (
              <option key={level} value={level}>
                {educationLevelLabels(t)[level]}
              </option>
            ))}
          </Select>
        </Field>
        <div>
          <InlineFieldError
            message={fieldErrorOf("certificationRequirements")}
            testId="posting-certifications"
          />
          <SkillChipsField
            label={t("editor.requirements.certification.label")}
            values={draft.certifications}
            onChange={(certifications) => patch({ certifications })}
            isDuplicate={isCertificationDuplicate}
            testId="posting-certifications"
            searchPath="/api/certifications"
            createLabel={(name) => t("editor.requirements.certification.createOption", { name })}
            removeLabel={(name) => t("editor.requirements.certification.remove", { name })}
          />
        </div>
      </fieldset>

      <fieldset className={SECTION_CLASSES} data-testid="section-materials">
        <legend className={LEGEND_CLASSES}>{t("editor.section.materials")}</legend>
        <InlineFieldError message={materialListError} testId="posting-materials" />
        {draft.materials.length > 0 ? (
          <ul className="m-0 flex list-none flex-col p-0" data-testid="posting-materials">
            {draft.materials.map((row, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: rows carry no natural identity (kind repeats); position is the id.
                key={index}
                className={ROW_CLASSES}
                data-testid={`posting-material-row-${index}`}
              >
                <Field
                  label={t("editor.materials.kind.label")}
                  error={materialRowErrorOf(index)}
                  errorTestId={`posting-material-row-${index}-error`}
                >
                  <Select
                    value={row.kind}
                    onChange={(event) =>
                      patchMaterial(index, { kind: event.target.value as JobMaterialKind })
                    }
                    invalid={materialRowErrorOf(index) !== undefined}
                    data-testid={`posting-material-kind-${index}`}
                  >
                    {materialKindOptions(t).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={t("editor.materials.detail")} required={row.kind === "other"}>
                  <Input
                    value={row.detail}
                    onChange={(event) => patchMaterial(index, { detail: event.target.value })}
                    invalid={materialRowErrorOf(index) !== undefined}
                    data-testid={`posting-material-detail-${index}`}
                  />
                </Field>
                <Field label={t("editor.materials.stage.label")}>
                  <Select
                    value={row.stage}
                    onChange={(event) =>
                      patchMaterial(index, { stage: event.target.value as JobMaterialStage })
                    }
                    data-testid={`posting-material-stage-${index}`}
                  >
                    {materialStageOptions(t).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={t("editor.materials.necessity.label")}>
                  <Select
                    value={row.necessity}
                    onChange={(event) =>
                      patchMaterial(index, {
                        necessity: event.target.value as MaterialNecessity,
                      })
                    }
                    data-testid={`posting-material-necessity-${index}`}
                  >
                    {materialNecessityOptions(t).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <div className="mt-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => removeMaterialRow(index)}
                    data-testid={`posting-material-remove-${index}`}
                  >
                    {t("editor.materials.remove")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        <div>
          <Button
            type="button"
            variant="outline"
            onClick={addMaterialRow}
            data-testid="posting-material-add"
          >
            {t("editor.materials.add")}
          </Button>
        </div>
      </fieldset>

      <fieldset className={SECTION_CLASSES} data-testid="section-labor-conditions">
        <legend className={LEGEND_CLASSES}>{t("editor.section.laborConditions")}</legend>

        <Field
          label={t("editor.field.contractType")}
          error={fieldErrorOf("contractType")}
          errorTestId="posting-contract-type-error"
        >
          <Select
            value={conditions.contractType}
            onChange={(event) =>
              patchConditions({
                contractType: event.target.value as ConditionsDraft["contractType"],
              })
            }
            invalid={fieldErrorOf("contractType") !== undefined}
            data-testid="posting-contract-type"
          >
            <option value="">{t("editor.unset")}</option>
            <option value="indefinite">{t("editor.contract.indefinite")}</option>
            <option value="fixed_term">{t("editor.contract.fixed_term")}</option>
          </Select>
        </Field>
        {conditions.contractType === "fixed_term" ? (
          <>
            <EditorField
              label={t("editor.field.contractEndDate")}
              value={conditions.contractEndDate}
              onChange={(contractEndDate) => patchConditions({ contractEndDate })}
              testId="posting-contract-end-date"
              error={fieldErrorOf("contractEndDate")}
            />
            <EditorField
              label={t("editor.field.renewalCriteria")}
              value={conditions.renewalCriteria}
              onChange={(renewalCriteria) => patchConditions({ renewalCriteria })}
              testId="posting-renewal-criteria"
              error={fieldErrorOf("renewalCriteria")}
            />
          </>
        ) : null}

        <Field
          label={t("editor.field.probation")}
          error={fieldErrorOf("probation")}
          errorTestId="posting-probation-error"
        >
          <Select
            value={conditions.probation}
            onChange={(event) =>
              patchConditions({ probation: event.target.value as ConditionsDraft["probation"] })
            }
            invalid={fieldErrorOf("probation") !== undefined}
            data-testid="posting-probation"
          >
            <option value="">{t("editor.unset")}</option>
            <option value="none">{t("editor.probation.none")}</option>
            <option value="exists">{t("editor.probation.exists")}</option>
          </Select>
        </Field>
        {conditions.probation === "exists" ? (
          <EditorField
            label={t("editor.field.probationDetail")}
            value={conditions.probationDetail}
            onChange={(probationDetail) => patchConditions({ probationDetail })}
            testId="posting-probation-detail"
            error={fieldErrorOf("probationDetail")}
          />
        ) : null}

        <Checkbox
          checked={conditions.hasWorkingHours}
          onChange={(event) => patchConditions({ hasWorkingHours: event.target.checked })}
          aria-invalid={fieldErrorOf("workingHours") !== undefined ? true : undefined}
          data-testid="posting-has-working-hours"
        >
          {t("editor.hasWorkingHours")}
        </Checkbox>
        <InlineFieldError
          message={fieldErrorOf("workingHours")}
          testId="posting-has-working-hours"
        />
        {conditions.hasWorkingHours ? (
          <>
            <EditorField
              label={t("editor.field.workStart")}
              value={conditions.workStart}
              onChange={(workStart) => patchConditions({ workStart })}
              testId="posting-work-start"
              required
              error={fieldErrorOf("workStart")}
            />
            <EditorField
              label={t("editor.field.workEnd")}
              value={conditions.workEnd}
              onChange={(workEnd) => patchConditions({ workEnd })}
              testId="posting-work-end"
              required
              error={fieldErrorOf("workEnd")}
            />
            <EditorField
              label={t("editor.field.breakMinutes")}
              value={conditions.breakMinutes}
              onChange={(breakMinutes) => patchConditions({ breakMinutes })}
              testId="posting-break-minutes"
              type="number"
              error={fieldErrorOf("breakMinutes")}
            />
            <Checkbox
              checked={conditions.overtime}
              onChange={(event) => patchConditions({ overtime: event.target.checked })}
              aria-invalid={fieldErrorOf("overtime") !== undefined ? true : undefined}
              data-testid="posting-overtime"
            >
              {t("editor.overtime")}
            </Checkbox>
            <InlineFieldError message={fieldErrorOf("overtime")} testId="posting-overtime" />
            <EditorField
              label={t("editor.field.holidays")}
              value={conditions.holidays}
              onChange={(holidays) => patchConditions({ holidays })}
              testId="posting-holidays"
              error={fieldErrorOf("holidays")}
            />
          </>
        ) : null}

        <fieldset className={FIELD_GROUP_CLASSES} data-testid="posting-social-insurance">
          <legend className={WIDGET_LABEL_CLASSES}>{t("editor.section.insurance")}</legend>
          <Checkbox
            checked={conditions.insuranceNoneApply}
            aria-describedby={insuranceHintId}
            onChange={(event) =>
              patchConditions({
                insuranceNoneApply: event.target.checked,
                insurance: event.target.checked ? [] : conditions.insurance,
              })
            }
            data-testid="posting-insurance-none"
          >
            {t("editor.insuranceNone")}
          </Checkbox>
          <span id={insuranceHintId} className="text-fg-muted text-sub">
            {t("editor.insuranceNoneHint")}
          </span>
          {socialInsuranceOptions(t).map(([value, label]) => (
            <Checkbox
              key={value}
              checked={conditions.insurance.includes(value)}
              disabled={conditions.insuranceNoneApply}
              onChange={(event) =>
                patchConditions({
                  insurance: event.target.checked
                    ? [...conditions.insurance, value]
                    : conditions.insurance.filter((kind) => kind !== value),
                })
              }
              data-testid={`posting-insurance-${value}`}
            >
              {label}
            </Checkbox>
          ))}
          <InlineFieldError
            message={fieldErrorOf("socialInsurance")}
            testId="posting-social-insurance"
          />
        </fieldset>

        <Field
          label={t("editor.field.smokingMeasures")}
          error={fieldErrorOf("smokingMeasures")}
          errorTestId="posting-smoking-measures-error"
        >
          <Select
            value={conditions.smokingMeasures}
            onChange={(event) =>
              patchConditions({
                smokingMeasures: event.target.value as ConditionsDraft["smokingMeasures"],
              })
            }
            invalid={fieldErrorOf("smokingMeasures") !== undefined}
            data-testid="posting-smoking-measures"
          >
            <option value="">{t("editor.unset")}</option>
            {smokingMeasureOptions(t).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        {conditions.smokingMeasures !== "" ? (
          <EditorField
            label={t("editor.field.smokingNote")}
            value={conditions.smokingNote}
            onChange={(smokingNote) => patchConditions({ smokingNote })}
            testId="posting-smoking-note"
            error={fieldErrorOf("smokingNote")}
          />
        ) : null}
      </fieldset>

      {/* Assigned people determine whose turn each decision becomes. */}
      <fieldset className={SECTION_CLASSES} data-testid="section-people">
        <legend className={LEGEND_CLASSES}>{t("brief.people.heading")}</legend>
        <p className="m-0 text-fg-muted text-body">{t("brief.people.lead")}</p>
        {shownResult && "peopleError" in shownResult ? (
          <Banner variant="error" data-testid="people-error">
            {shownResult.peopleError}
          </Banner>
        ) : null}
        <PeoplePickRow
          label={t("brief.people.owners")}
          hint={t("brief.people.ownersHint")}
          selected={people.owners}
          options={memberOptions}
          onChange={(owners) => setPeople((current) => ({ ...current, owners }))}
          minOne
          testId="people-owners"
        />
        <PeoplePickRow
          label={t("brief.people.interviewers")}
          hint={t("brief.people.interviewersHint")}
          selected={people.interviewers}
          options={memberOptions}
          onChange={(interviewers) => setPeople((current) => ({ ...current, interviewers }))}
          testId="people-interviewers"
        />
        {/* Staff-side confidentiality (ADR-0149): a setting, not a decision —
            neutral styling, and the disabled state carries its reason in one
            sentence (§9-6). */}
        <div>
          <Checkbox
            checked={assigneeOnly}
            disabled={!viewerAmongPeople}
            onChange={(event) => setAssigneeOnly(event.target.checked)}
            data-testid="people-assignee-only"
          >
            {t("brief.people.assigneeOnly")}
          </Checkbox>
          {viewerAmongPeople ? (
            <p className="m-0 mt-1 text-fg-faint text-sub">{t("brief.people.assigneeOnlyNote")}</p>
          ) : (
            <p
              className="m-0 mt-1 text-fg-faint text-sub"
              data-testid="assignee-only-disabled-reason"
            >
              {t("brief.people.assigneeOnlyDisabledReason")}
            </p>
          )}
        </div>
      </fieldset>

      <fieldset className={SECTION_CLASSES} data-testid="section-delegation">
        <legend className={LEGEND_CLASSES}>{t("brief.delegation.heading")}</legend>
        <div>
          <span className={WIDGET_LABEL_CLASSES}>{t("brief.delegation.operations")}</span>
          <p className="m-0 text-body text-fg" data-testid="delegation-state">
            {published ? t("brief.delegation.active") : t("brief.delegation.inactive")}
          </p>
        </div>
        {/*
         * Unsaved postings without a target show only the placeholder chip. Saved
         * postings expose status and navigation before or after publication.
         */}
        <div data-testid="delegation-tell-row">
          <span className={WIDGET_LABEL_CLASSES}>{t("brief.tell.label")}</span>
          <p className="m-0 text-fg-muted text-sub">{t("brief.tell.note")}</p>
          {tellOrgLine !== null ? (
            // The standing inheritance line: rows inherited from the
            // org defaults and how many this job overrides — a fact, no badge.
            <p className="m-0 mt-1 text-fg-muted text-sub" data-testid="tell-org-line">
              {tellOrgLine}
            </p>
          ) : null}
          {isSavedPosting ? (
            <p className="m-0 mt-1.5 flex items-center gap-2">
              <Chip tier={2} data-testid="tell-state">
                {tellFilled === 0
                  ? t("brief.tell.empty")
                  : t("brief.tell.filled", { n: String(tellFilled) })}
              </Chip>
              <Link
                to={`/jobs/${jobId}/tell`}
                // Its own hover-only face stays; the coarse hit box joins (D-212).
                className={cn(
                  "coarse-hit-target rounded-input text-body text-wire-text hover:underline",
                  FOCUS_RING,
                )}
                data-testid="tell-link"
              >
                {tellFilled === 0 ? t("brief.tell.write") : t("brief.tell.readEdit")}
              </Link>
            </p>
          ) : (
            <Chip tier={2} wrap className="mt-1.5" data-testid="tell-state">
              {t("brief.tell.afterPublish")}
            </Chip>
          )}
        </div>
      </fieldset>

      <div className="flex items-center gap-3">
        <Button
          type="button"
          variant="solid"
          className="whitespace-nowrap"
          onClick={onSave}
          ref={saveHand?.hand}
          disabled={busy}
          keepsFocus={saveHand?.holds}
          busy={pressed === "save"}
          data-testid="posting-save"
        >
          {isNew ? t("new.submit") : t("editor.save")}
        </Button>
        {published ? (
          <p className="m-0 text-fg-muted text-sub">{t("brief.publish.publishedNote")}</p>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      {shownResult && "error" in shownResult ? (
        <FormErrorSummary testId="save-error" answer={shownResult}>
          {shownResult.error}
        </FormErrorSummary>
      ) : null}
      <FormErrorSummary testId="field-errors" items={summaryItems} />
      {shownResult && "unmetItems" in shownResult ? (
        <FormErrorSummary testId="publish-blocked" answer={shownResult}>
          {t("edit.publishBlocked", {
            items: shownResult.unmetItems
              .map((id) => itemLabels[id as JobPostingPublishItemId] ?? id)
              .join(t("common:separator.enumeration")),
          })}
        </FormErrorSummary>
      ) : null}
      {/*
       * The editor owns its own column geometry. Defining the variable on the
       * host page left `/jobs/new` without one, where the invalid
       * `grid-template-columns` silently fell back to content-sized columns and
       * handed the rail more width than the document.
       */}
      <div
        className="grid grid-cols-1 items-start gap-x-5 gap-y-0 min-[1000px]:grid-cols-(--brief-cols)"
        style={{ "--brief-cols": "minmax(0,1fr) 380px" } as CSSProperties}
      >
        {/*
         * The accepted mock keeps the document first on narrow screens and
         * places both rails in the fixed 380px consequence column on wide screens.
         */}
        {importRail !== undefined || visibleReview !== undefined ? (
          <aside
            className="order-1 min-w-0 empty:hidden min-[1000px]:col-start-2 min-[1000px]:row-start-1"
            data-testid="brief-import-rail-slot"
          >
            {importRail}
            {visibleReview !== undefined ? (
              <JobImportReviewPanel
                review={visibleReview}
                busy={busy}
                onApplyPublicFact={applyPublicFact}
                onTakeConflict={takeConflict}
                onDismiss={(entry) => resolveImport(entry, "dismissed")}
              />
            ) : null}
          </aside>
        ) : null}
        <div className="order-2 min-w-0 min-[1000px]:col-start-1 min-[1000px]:row-span-2 min-[1000px]:row-start-1">
          {previewing ? (
            <JobPostingPreview
              posting={assembled}
              organizationName={organizationName}
              companyIntro={companyIntro}
            />
          ) : (
            form
          )}
        </div>

        {/* Consequences of the current draft follow the import rail. */}
        <div className="order-3 flex flex-col gap-4 min-[1000px]:col-start-2">
          <Card data-testid="publish-check-card">
            <CardTitle>{t("edit.publishHeading")}</CardTitle>
            <ul
              className="m-0 mt-3 flex list-none flex-col gap-1.5 p-0"
              data-testid="publish-checklist"
            >
              {readiness.items.map((item) => (
                <li
                  key={item.id}
                  className={cn("text-sub", item.met ? "text-fg" : "text-fg-muted")}
                  data-testid={`publish-item-${item.id}`}
                  data-met={item.met}
                >
                  {item.met ? "✓" : "✗"} {itemLabels[item.id]}
                  {item.id === "employer_name" && !item.met ? (
                    // Only a missing hiring organization name gets this remediation
                    // link. The server normally enforces the organization name, so this
                    // branch is exceptional.
                    <>
                      {" "}
                      <Link
                        to="/company"
                        className={cn("inline-link rounded-input text-meta", FOCUS_RING)}
                        data-testid="publish-item-employer-name-link"
                      >
                        {t("brief.checkEmployerNameLink")}
                      </Link>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="m-0 mt-3 text-fg-muted text-sub" data-testid="publish-check-note">
              {readiness.ready
                ? t("brief.checkReady")
                : t("brief.checkRemaining", { n: String(unmetLabels.length) })}
            </p>
          </Card>

          <Card data-testid="fit-count-card">
            <CardTitle>{t("brief.fit.heading")}</CardTitle>
            {countFailure !== null ? null : (
              <>
                <p
                  ref={countLine}
                  tabIndex={-1}
                  className={cn("m-0 mt-2 rounded-input text-fg text-section", FOCUS_RING)}
                  data-testid="fit-count"
                >
                  {count === undefined
                    ? t("brief.fit.loading")
                    : t("brief.fit.count", { n: formatNumber(count, locale) })}
                </p>
                <p className="m-0 mt-2 text-fg-muted text-sub" data-testid="fit-note">
                  {countedFacets.length > 0
                    ? t("brief.fit.note", { facets: countedFacets.join(t("brief.listSeparator")) })
                    : t("brief.fit.noteUnfiltered")}
                </p>
              </>
            )}
            <div
              className={
                countFailure !== null ? "mt-2 flex flex-wrap items-center gap-3" : undefined
              }
            >
              <p className="m-0 min-w-0 text-fg-muted text-sub">
                {/* Resident, so the sentence is announced when it arrives. A
                    pressed read takes it out of the announcement until its
                    answer, so a second failure is said again; a re-read the
                    criteria started leaves it as it is, and says nothing twice. */}
                <span role="status" data-testid="fit-count-read-failed">
                  {countFailure !== null && !countRetrying
                    ? t("common:error.readFailed", {
                        defaultValue: "Could not load. Check your connection and try again.",
                      })
                    : ""}
                </span>
                {countRetrying ? (
                  <span aria-hidden="true">
                    {t("common:error.readFailed", {
                      defaultValue: "Could not load. Check your connection and try again.",
                    })}
                  </span>
                ) : null}
              </p>
              {countFailure !== null ? (
                <Button
                  ref={countRetry}
                  type="button"
                  size="sm"
                  busy={countRetrying}
                  disabled={countRetrying}
                  data-testid="fit-count-read-failed-retry"
                  onClick={() => {
                    setPressedFailure(isReadFailed(countData) ? countData : null);
                    countShown.current.pressedOver = countData;
                    void loadCount.current(`/candidates/count?${facetSearch}`);
                  }}
                >
                  {t("common:error.reload", { defaultValue: "Reload" })}
                </Button>
              ) : null}
            </div>
          </Card>

          <Card data-testid="preview-card">
            <CardTitle>{t("brief.preview.heading")}</CardTitle>
            <Button
              type="button"
              variant="outline"
              className="mt-3"
              onClick={() => setPreviewing((current) => !current)}
              data-testid="preview-toggle"
            >
              {previewing ? t("brief.preview.back") : t("brief.preview.open")}
            </Button>
          </Card>

          {/* A frame (§12): the unpublish hand leaves with its answer, and the
              page's heading is a screen away from where it stood (D-420). */}
          <Card
            role="group"
            aria-labelledby={publishHeadingId}
            {...LIST_FRAME_PROPS}
            className="outline-none"
            data-testid="publish-card"
          >
            <CardTitle id={publishHeadingId}>{t("brief.publish.heading")}</CardTitle>
            {published ? (
              <>
                <p className="m-0 mt-2 text-fg-muted text-sub">
                  {t("brief.publish.publishedNote")}
                </p>
                {/* Keep unpublish as a lower-emphasis secondary action. It asks
                  once in place before it leaves the market (D-197): the armed
                  face names the posting and what the candidate side sees. */}
                <Confirm
                  armed={armedPublishState === "unpublish"}
                  onArmedChange={(next) => setArmedPublishState(next ? "unpublish" : null)}
                  className="mt-3 w-full"
                  question={
                    // The saved title: unpublish touches no content, so the
                    // live posting is the one the question names.
                    <span data-testid="posting-unpublish-question">
                      {t("brief.publish.unpublishQuestion", { title: initialPosting.title })}
                    </span>
                  }
                  trigger={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="mt-3"
                      disabled={busy}
                      busy={pressed === "unpublish"}
                      data-testid="posting-unpublish"
                    >
                      {t("edit.unpublish")}
                    </Button>
                  }
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onUnpublish}
                    disabled={busy}
                    data-testid="posting-unpublish-confirm"
                  >
                    {t("edit.unpublish")}
                  </Button>
                </Confirm>
              </>
            ) : (
              <>
                {/*
                 * Enable publication only after every check passes — the twelve
                 * statutory items plus any organization-required overlay items. Publication is the delegation: the job
                 * goes live and the agent's hands are on immediately — so it
                 * asks once in place first (D-197), naming the posting and
                 * what publishing puts in front of candidates.
                 * Otherwise keep the action disabled and list unmet checks.
                 */}
                <Confirm
                  armed={armedPublishState === "publish"}
                  onArmedChange={(next) => setArmedPublishState(next ? "publish" : null)}
                  className="mt-3 w-full"
                  question={
                    // The draft's title: publish saves first, so the title
                    // about to go live is the one being edited.
                    <span data-testid="posting-publish-question">
                      {t("brief.publish.question", { title: draft.title })}
                    </span>
                  }
                  trigger={
                    <Button
                      type="button"
                      variant="solid"
                      className="mt-3"
                      disabled={busy || !readiness.ready}
                      busy={pressed === "publish"}
                      data-testid="posting-publish"
                    >
                      {t("brief.publish.publishNow")}
                    </Button>
                  }
                >
                  <Button
                    type="button"
                    variant="solid"
                    onClick={onPublish}
                    disabled={busy || !readiness.ready}
                    data-testid="posting-publish-confirm"
                  >
                    {t("brief.publish.publishNow")}
                  </Button>
                </Confirm>
                {!readiness.ready ? (
                  <p className="m-0 mt-2 text-fg-muted text-sub" data-testid="publish-unmet">
                    {t("brief.publish.unmet", {
                      items: unmetLabels.join(t("common:separator.enumeration")),
                    })}
                  </p>
                ) : null}
              </>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
