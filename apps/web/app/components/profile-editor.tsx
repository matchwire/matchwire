import {
  type Award,
  BASICS_SUMMARY_MAX_LENGTH,
  type CandidateProfile,
  type Certificate,
  type EducationEntry,
  type EntrySection,
  LANGUAGE_FLUENCY_LEVELS,
  type LanguageCode,
  type LanguageFluency,
  type LanguageSkill,
  languageFluencyLabels,
  languageName,
  mw7LevelOfSkillProficiencyTier,
  normalizeSkillTerm,
  resolveLanguageTier,
  SKILL_PROFICIENCY_TIERS,
  type Skill,
  type SkillProficiencyTier,
  skillProficiencyTierLabels,
  skillProficiencyTierOf,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { prune } from "../lib/prune";
import { isRequiredProfileField } from "../profile-required-fields";
import type { OwnContacts } from "../profile.server";
import type { ClaimTrustBadge } from "../verification.server";
import {
  EntryFormShell,
  IntentFailureBanner,
  type PeriodValue,
  PeriodFields,
  YearMonthSelects,
  isConflictFailure,
  periodDates,
  splitFieldErrors,
  useEntryAddress,
  useLiveRequiredError,
  useProfileIntent,
} from "./profile-entry-form";
import {
  EntryListSection,
  SECTION_CLASSES,
  SECTION_HEAD_CLASSES,
  SECTION_TITLE_CLASSES,
  SectionStatusChip,
} from "./profile-entry-section";
import { LinksSection } from "./profile-links";
import { formatIsoParts, parseIsoParts, periodText } from "./profile-period";
import { SkillsSection } from "./profile-skills-section";
import { WorkSection } from "./profile-work-section";
import { RewriteButton, useRewriteField } from "./rewrite-parts";
import { parseSkillHits } from "./skill-term-hits";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { Field } from "./ui/field";
import { Input, Textarea } from "./ui/input";
import { LanguageCombobox } from "./ui/language-combobox";
import { Select } from "./ui/select";
import { TermCombobox } from "./ui/term-combobox";
import { toast } from "./ui/toast";
import { ProfileDirtyBoundary, useProfileDirtyState } from "./profile-dirty-state";

/**
 * The profile workspace supports entry-level create, edit, and delete. Each
 * entry confirms through its own inline form and fetcher. Basics alone retains
 * a small `update-basics` save; negotiation fields live under
 * `/conditions`. The server reparses the full document with canonical
 * Zod, so this client never reimplements contract validation. Loader data is
 * revalidated after each confirmation, while open forms retain local state so
 * saving one section cannot erase typing in another.
 */

/** One-line description per rung, rendered inside each option. */
function fluencyHints(t: TFunction): Record<LanguageFluency, string> {
  return {
    native: t("profile:editor.language.fluencyHint.native"),
    fluent: t("profile:editor.language.fluencyHint.fluent"),
    business: t("profile:editor.language.fluencyHint.business"),
    daily: t("profile:editor.language.fluencyHint.daily"),
    basic: t("profile:editor.language.fluencyHint.basic"),
  };
}

/** Convert a stored mw7 value to the closest candidate-facing five-level tier. */
export function proficiencyLevelForUi(level: number | undefined): string {
  if (level === undefined) return "";
  return String(skillProficiencyTierOf(level));
}

/** Convert a candidate-facing five-level tier to the compatible canonical value. */
export function proficiencyLevelForStorage(level: string): number {
  const tier = Number(level);
  if (!(SKILL_PROFICIENCY_TIERS as readonly number[]).includes(tier)) {
    throw new Error("Invalid proficiency UI level");
  }
  return mw7LevelOfSkillProficiencyTier(tier as SkillProficiencyTier);
}

const ENTRY_TITLE_CLASSES = "wrap-anywhere font-semibold text-body text-fg";
const ENTRY_META_CLASSES = "wrap-anywhere text-fg-muted text-sub";

function useEntrySubmit(
  section: string,
  {
    index,
    version,
    onClose,
    onSaved,
    extraFields,
    initial,
    opened,
    sectionLength,
  }: EntryFormProps<object>,
): {
  intent: ReturnType<typeof useProfileIntent>;
  submitEntry: (entry: object) => void;
} {
  const address = useEntryAddress(opened === undefined ? initial : opened, sectionLength);
  const intent = useProfileIntent({
    scope: `${section}-form`,
    onOk: () => {
      onSaved?.();
      onClose();
    },
    onFailure: (failure) => {
      if (isConflictFailure(failure)) address.onConflict();
    },
  });
  return {
    intent,
    submitEntry: (entry) =>
      intent.submit({
        _action: "upsert-entry",
        section,
        index: String(index),
        entry: JSON.stringify(entry),
        expectedVersion: String(version),
        ...address.fields(),
        ...extraFields,
      }),
  };
}

export interface EntryFormProps<T> {
  initial?: T;
  index: number;
  version: number;
  onClose: () => void;
  /** Called as a save closes the form, before `onClose`: a cancel calls only that one. */
  onSaved?: () => void;
  /** Extra intent fields carrying import-source consumption identifiers. */
  extraFields?: Record<string, string>;
  /**
   * The stored entry the form edits when that is not `initial` (the import
   * review prefills from a draft); `null` when the form adds an entry.
   */
  opened?: T | null;
  /** How many entries the section holds (see `useEntryAddress`). */
  sectionLength?: number;
}

/**
 * Study-type options store the current locale's label. The contract remains a
 * free-form string, so an existing value outside the curated options is added
 * as an option and changes only after an explicit edit. Keys follow the literal
 * translation pattern in `docs/i18n.md`.
 */
function studyTypeOptions(t: TFunction): readonly string[] {
  return [
    t("profile:editor.studyType.bachelor"),
    t("profile:editor.studyType.master"),
    t("profile:editor.studyType.doctorate"),
    t("profile:editor.studyType.kosen"),
    t("profile:editor.studyType.vocational"),
    t("profile:editor.studyType.highSchool"),
  ];
}

export function EducationEntryForm(props: EntryFormProps<EducationEntry>) {
  const { initial, onClose } = props;
  const { t } = useTranslation("profile");
  const [institution, setInstitution] = useState(initial?.institution ?? "");
  const [area, setArea] = useState(initial?.area ?? "");
  const [studyType, setStudyType] = useState(initial?.studyType ?? "");
  const studyTypes = studyTypeOptions(t);
  const [period, setPeriod] = useState<PeriodValue>(() => {
    const start = parseIsoParts(initial?.startDate);
    const end = parseIsoParts(initial?.endDate);
    return {
      start,
      end,
      // Explicit stored declaration wins; legacy entries keep the
      // start-without-end derivation until their next save explicates it.
      current:
        initial?.current ??
        (initial !== undefined && start.year !== undefined && end.year === undefined),
    };
  });
  const { intent, submitEntry } = useEntrySubmit("education", props);
  const fieldErrors = splitFieldErrors(intent.failure, "education", [
    "institution",
    "area",
    "studyType",
  ]);
  const institutionLive = useLiveRequiredError(institution);
  const institutionError = institutionLive.error ?? fieldErrors.fieldErrorOf("institution");
  return (
    <EntryFormShell
      testId="education-form"
      submitLabel={initial === undefined ? t("editor.entry.add") : t("editor.entry.save")}
      busy={intent.busy}
      failure={fieldErrors.residual}
      fieldTargets={{
        institution: "education-form-institution",
        area: "education-form-area",
        studyType: "education-form-study-type",
      }}
      onSubmit={() =>
        submitEntry(prune({ ...initial, institution, area, studyType, ...periodDates(period) }))
      }
      onCancel={onClose}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label={t("editor.field.institution")}
          required={isRequiredProfileField("education", "institution")}
          error={institutionError}
        >
          <Input
            value={institution}
            invalid={institutionError !== undefined}
            onChange={(event) => {
              institutionLive.markEdited();
              setInstitution(event.target.value);
            }}
            data-testid="education-form-institution"
          />
        </Field>
        <Field label={t("editor.field.area")} error={fieldErrors.fieldErrorOf("area")}>
          <Input
            value={area}
            invalid={fieldErrors.fieldErrorOf("area") !== undefined}
            onChange={(event) => setArea(event.target.value)}
            placeholder={t("editor.field.areaPlaceholder")}
            data-testid="education-form-area"
          />
        </Field>
        <Field label={t("editor.field.studyType")} error={fieldErrors.fieldErrorOf("studyType")}>
          <Select
            value={studyType}
            invalid={fieldErrors.fieldErrorOf("studyType") !== undefined}
            onChange={(event) => setStudyType(event.target.value)}
            data-testid="education-form-study-type"
          >
            <option value="">{t("editor.unset")}</option>
            {/* Preserve an existing free-form study type as an additional option. */}
            {studyType !== "" && !studyTypes.includes(studyType) ? (
              <option value={studyType}>{studyType}</option>
            ) : null}
            {studyTypes.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <PeriodFields
        value={period}
        onChange={setPeriod}
        currentLabel={t("editor.period.currentEducation")}
        testIdPrefix="education-form"
      />
    </EntryFormShell>
  );
}

/**
 * The skill name rides the shared `TermCombobox` (single mode — the input IS
 * the value) over `/api/skills`, following the work-form company-name shape:
 * Field-less because the listbox must not live inside a `<label>`. The host
 * may hand over `siblingSkillKeys` (normalized keys of the OTHER entries in
 * its population, own initial excluded): colliding hits are dropped, the
 * register row is suppressed, and a colliding save stops client-side with a
 * name field error — the guard the schema does not yet carry.
 */
export function SkillEntryForm(
  props: EntryFormProps<Skill> & {
    /** `normalizeSkillTerm` keys of sibling skill names — the client duplicate guard. */
    siblingSkillKeys?: readonly string[];
  },
) {
  const { initial, onClose, siblingSkillKeys } = props;
  const { t, i18n } = useTranslation("profile");
  const [name, setName] = useState(initial?.name ?? "");
  const [level, setLevel] = useState(() => proficiencyLevelForUi(initial?.proficiency?.level));
  // Set on a blocked save; any name edit clears it (the value changed).
  const [duplicateName, setDuplicateName] = useState(false);
  const { intent, submitEntry } = useEntrySubmit("skills", props);
  const fieldErrors = splitFieldErrors(intent.failure, "skills", ["name", "proficiency"]);
  const nameLive = useLiveRequiredError(name);
  const siblingKeys = new Set(siblingSkillKeys ?? []);
  const collides = (raw: string) => siblingKeys.has(normalizeSkillTerm(raw.trim()));
  const nameError =
    nameLive.error ??
    (duplicateName ? t("editor.error.duplicateSkill") : undefined) ??
    fieldErrors.fieldErrorOf("name");
  const editName = (next: string) => {
    nameLive.markEdited();
    setDuplicateName(false);
    setName(next);
  };
  return (
    <EntryFormShell
      testId="skills-form"
      submitLabel={initial === undefined ? t("editor.entry.add") : t("editor.entry.save")}
      busy={intent.busy}
      failure={fieldErrors.residual}
      fieldTargets={{ name: "skills-form-name-input", level: "skills-form-level" }}
      onSubmit={() => {
        if (collides(name)) {
          setDuplicateName(true);
          return;
        }
        submitEntry(
          prune({
            ...initial,
            name,
            proficiency:
              level === "" ? undefined : { scale: "mw7", level: proficiencyLevelForStorage(level) },
          }),
        );
      }}
      onCancel={onClose}
    >
      {/* Field-less on purpose: the listbox must not live inside a <label>
          — this shell mirrors Field's visual structure. */}
      <div data-testid="skills-form-name-field">
        <span className="mb-1 flex items-baseline gap-1.5 text-fg-muted text-meta">
          {t("editor.field.skillName")}
          {isRequiredProfileField("skills", "name") ? (
            <span className="text-fg-faint text-legend">{t("common:ui.required")}</span>
          ) : null}
        </span>
        <TermCombobox
          mode="single"
          value={name}
          onValueChange={editName}
          searchPath="/api/skills"
          parseHits={(data) => parseSkillHits(data, collides)}
          normalizeTerm={normalizeSkillTerm}
          onPick={(hit) => editName(hit.label)}
          createLabel={(text) => t("editor.skills.createOption", { name: text })}
          canCreate={(text) => !collides(text)}
          onCreate={editName}
          invalid={nameError !== undefined}
          ariaLabel={t("editor.field.skillName")}
          inputClassName="h-control"
          data-testid="skills-form-name"
        />
        {nameError !== undefined && nameError !== null ? (
          <span className="mt-1 block text-error-text text-sub">{nameError}</span>
        ) : null}
      </div>
      <Field label={t("editor.field.proficiency")} error={fieldErrors.fieldErrorOf("proficiency")}>
        <Select
          value={level}
          invalid={fieldErrors.fieldErrorOf("proficiency") !== undefined}
          onChange={(event) => setLevel(event.target.value)}
          data-testid="skills-form-level"
        >
          <option value="">{t("editor.unset")}</option>
          {/* The fit report reads the same table, so a company sees the label picked here. */}
          {skillProficiencyTierLabels(i18n.language).map((label, levelIndex) => (
            <option key={label} value={levelIndex + 1}>
              {label}
            </option>
          ))}
        </Select>
      </Field>
    </EntryFormShell>
  );
}

/**
 * Language row editor (ADR-0174): the name is a searchable select over the
 * closed code vocabulary, and the level is the common 5-tier ladder only —
 * the contract's one level key (`fluency`, 3.0.0).
 */
export function LanguageEntryForm(props: EntryFormProps<LanguageSkill>) {
  const { initial, onClose } = props;
  const { t, i18n } = useTranslation("profile");
  const dirtyState = useProfileDirtyState();
  const [code, setCode] = useState<LanguageCode | "">(initial?.language ?? "");
  const [text, setText] = useState(() =>
    initial?.language === undefined ? "" : languageName(initial.language, i18n.language),
  );
  const [tier, setTier] = useState<LanguageFluency | "">(
    () => (initial === undefined ? undefined : resolveLanguageTier(initial)) ?? "",
  );
  const { intent, submitEntry } = useEntrySubmit("languages", props);
  const fieldErrors = splitFieldErrors(intent.failure, "languages", ["language", "fluency"]);
  const languageLive = useLiveRequiredError(code);
  const languageError = languageLive.error ?? fieldErrors.fieldErrorOf("language");
  const levelError = fieldErrors.fieldErrorOf("fluency");
  // The fit report reads the same table, so a company sees the label picked here.
  const labels = languageFluencyLabels(i18n.language);
  const hints = fluencyHints(t);
  return (
    <EntryFormShell
      testId="languages-form"
      submitLabel={initial === undefined ? t("editor.entry.add") : t("editor.entry.save")}
      busy={intent.busy}
      failure={fieldErrors.residual}
      fieldTargets={{
        language: "languages-form-language",
        fluency: "languages-form-level",
      }}
      onSubmit={() =>
        submitEntry(
          prune({
            ...initial,
            language: code,
            fluency: tier === "" ? undefined : tier,
          }),
        )
      }
      onCancel={onClose}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {/* Field-less on purpose: the listbox must not live inside a <label>
            — this shell mirrors Field's visual structure. */}
        <div data-testid="languages-form-language-field">
          <span className="mb-1 flex items-baseline gap-1.5 text-fg-muted text-meta">
            {t("editor.field.language")}
            {isRequiredProfileField("languages", "language") ? (
              <span className="text-fg-faint text-legend">{t("common:ui.required")}</span>
            ) : null}
          </span>
          <LanguageCombobox
            value={text}
            onValueChange={(next) => {
              languageLive.markEdited();
              setText(next);
              // Typing invalidates the settled pick; a code is required to save.
              setCode("");
            }}
            onPick={(picked, label) => {
              languageLive.markEdited();
              dirtyState?.markDirty("languages-form");
              setCode(picked);
              setText(label);
            }}
            invalid={languageError !== undefined}
            ariaLabel={t("editor.field.language")}
            inputClassName="h-control"
            data-testid="languages-form-language"
          />
          {languageError !== undefined && languageError !== null ? (
            <span className="mt-1 block text-error-text text-sub">{languageError}</span>
          ) : null}
        </div>
        <Field
          label={t("editor.field.level")}
          error={levelError}
          hint={tier === "" ? undefined : hints[tier]}
        >
          <Select
            value={tier}
            invalid={levelError !== undefined}
            onChange={(event) => setTier(event.target.value as LanguageFluency | "")}
            data-testid="languages-form-level"
          >
            <option value="">{t("editor.unset")}</option>
            {[...LANGUAGE_FLUENCY_LEVELS].reverse().map((level) => (
              <option key={level} value={level}>
                {labels[level]}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {/* Test passes and scores are certificate claims, never levels (ADR-0174). */}
    </EntryFormShell>
  );
}

/** Certificate years descend from the current year to 1990 and store ISO year precision. */
const CERTIFICATE_YEAR_FLOOR = 1990;

function certificateYearOptions(): readonly string[] {
  const top = new Date().getFullYear();
  const years: string[] = [];
  for (let year = top; year >= CERTIFICATE_YEAR_FLOOR; year -= 1) years.push(String(year));
  return years;
}

/**
 * The certificate name rides the shared `TermCombobox` (single mode — the
 * input IS the value) over `/api/certifications`, the `SkillEntryForm` shape: Field-less
 * because the listbox must not live inside a `<label>`.
 * The host may hand over `siblingCertificateKeys` (normalized keys of the
 * OTHER entries in its population, own initial excluded): colliding hits are
 * dropped, the register row is suppressed, and a colliding save stops
 * client-side with a name field error — the guard the schema does not yet
 * carry.
 */
export function CertificateEntryForm(
  props: EntryFormProps<Certificate> & {
    /** `normalizeSkillTerm` keys of sibling certificate names — the client duplicate guard. */
    siblingCertificateKeys?: readonly string[];
  },
) {
  const { initial, onClose, siblingCertificateKeys } = props;
  const { t } = useTranslation("profile");
  const [name, setName] = useState(initial?.name ?? "");
  const [date, setDate] = useState(initial?.date?.slice(0, 4) ?? "");
  const [issuer, setIssuer] = useState(initial?.issuer ?? "");
  // Set on a blocked save; any name edit clears it (the value changed).
  const [duplicateName, setDuplicateName] = useState(false);
  const years = certificateYearOptions();
  const { intent, submitEntry } = useEntrySubmit("certificates", props);
  const fieldErrors = splitFieldErrors(intent.failure, "certificates", ["name", "date", "issuer"]);
  const nameLive = useLiveRequiredError(name);
  const siblingKeys = new Set(siblingCertificateKeys ?? []);
  const collides = (raw: string) => siblingKeys.has(normalizeSkillTerm(raw.trim()));
  const nameError =
    nameLive.error ??
    (duplicateName ? t("editor.error.duplicateCertificate") : undefined) ??
    fieldErrors.fieldErrorOf("name");
  const editName = (next: string) => {
    nameLive.markEdited();
    setDuplicateName(false);
    setName(next);
  };
  return (
    <EntryFormShell
      testId="certificates-form"
      submitLabel={initial === undefined ? t("editor.entry.add") : t("editor.entry.save")}
      busy={intent.busy}
      failure={fieldErrors.residual}
      fieldTargets={{
        name: "certificates-form-name-input",
        date: "certificates-form-date",
        issuer: "certificates-form-issuer",
      }}
      onSubmit={() => {
        if (collides(name)) {
          setDuplicateName(true);
          return;
        }
        submitEntry(prune({ ...initial, name, date, issuer }));
      }}
      onCancel={onClose}
    >
      {/* Field-less on purpose: the listbox must not live inside a <label>
          — this shell mirrors Field's visual structure. */}
      <div data-testid="certificates-form-name-field">
        <span className="mb-1 flex items-baseline gap-1.5 text-fg-muted text-meta">
          {t("editor.field.certificateName")}
          {isRequiredProfileField("certificates", "name") ? (
            <span className="text-fg-faint text-legend">{t("common:ui.required")}</span>
          ) : null}
        </span>
        <TermCombobox
          mode="single"
          value={name}
          onValueChange={editName}
          searchPath="/api/certifications"
          parseHits={(data) => parseSkillHits(data, collides)}
          normalizeTerm={normalizeSkillTerm}
          onPick={(hit) => editName(hit.label)}
          createLabel={(text) => t("editor.certificates.createOption", { name: text })}
          canCreate={(text) => !collides(text)}
          onCreate={editName}
          invalid={nameError !== undefined}
          ariaLabel={t("editor.field.certificateName")}
          inputClassName="h-control"
          data-testid="certificates-form-name"
        />
        {nameError !== undefined && nameError !== null ? (
          <span className="mt-1 block text-error-text text-sub">{nameError}</span>
        ) : null}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("editor.field.certificateYear")} error={fieldErrors.fieldErrorOf("date")}>
          <Select
            value={date}
            invalid={fieldErrors.fieldErrorOf("date") !== undefined}
            onChange={(event) => setDate(event.target.value)}
            data-testid="certificates-form-date"
          >
            <option value="">{t("editor.unset")}</option>
            {years.map((year) => (
              <option key={year} value={year}>
                {t("editor.period.yearOnly", { year })}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("editor.field.issuer")} error={fieldErrors.fieldErrorOf("issuer")}>
          <Input
            value={issuer}
            invalid={fieldErrors.fieldErrorOf("issuer") !== undefined}
            onChange={(event) => setIssuer(event.target.value)}
            data-testid="certificates-form-issuer"
          />
        </Field>
      </div>
    </EntryFormShell>
  );
}

export function AwardEntryForm(props: EntryFormProps<Award>) {
  const { initial, onClose } = props;
  const { t } = useTranslation("profile");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [dateParts, setDateParts] = useState(() => parseIsoParts(initial?.date));
  const [dateEdited, setDateEdited] = useState(false);
  const [awarder, setAwarder] = useState(initial?.awarder ?? "");
  const { intent, submitEntry } = useEntrySubmit("awards", props);
  const fieldErrors = splitFieldErrors(intent.failure, "awards", ["title", "date", "awarder"]);
  const titleLive = useLiveRequiredError(title);
  const titleError = titleLive.error ?? fieldErrors.fieldErrorOf("title");
  const dateError = fieldErrors.fieldErrorOf("date");
  const dateErrorId = useId();
  return (
    <EntryFormShell
      testId="awards-form"
      submitLabel={initial === undefined ? t("editor.entry.add") : t("editor.entry.save")}
      busy={intent.busy}
      failure={fieldErrors.residual}
      fieldTargets={{
        title: "awards-form-title",
        date: "awards-form-date-year",
        awarder: "awards-form-awarder",
      }}
      onSubmit={() =>
        submitEntry(
          prune({
            ...initial,
            title,
            date: dateEdited ? formatIsoParts(dateParts) : initial?.date,
            awarder,
          }),
        )
      }
      onCancel={onClose}
    >
      <Field
        label={t("editor.field.awardTitle")}
        required={isRequiredProfileField("awards", "title")}
        error={titleError}
      >
        <Input
          value={title}
          invalid={titleError !== undefined}
          onChange={(event) => {
            titleLive.markEdited();
            setTitle(event.target.value);
          }}
          data-testid="awards-form-title"
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <fieldset
          aria-describedby={dateError === undefined ? undefined : dateErrorId}
          className="m-0 min-w-0 border-0 p-0"
          data-testid="awards-form-date-group"
        >
          <legend className="mb-1 block text-meta text-fg-muted">
            {t("editor.field.awardDate")}
          </legend>
          <YearMonthSelects
            parts={dateParts}
            onChange={(next) => {
              setDateEdited(true);
              setDateParts(next);
            }}
            testIdPrefix="awards-form-date"
            yearAria={t("editor.period.awardYearAria")}
            monthAria={t("editor.period.awardMonthAria")}
            invalid={dateError !== undefined}
            describedBy={dateError === undefined ? undefined : dateErrorId}
          />
          {dateError === undefined ? null : (
            <span id={dateErrorId} className="mt-1 block text-error-text text-sub">
              {dateError}
            </span>
          )}
        </fieldset>
        <Field label={t("editor.field.awarder")} error={fieldErrors.fieldErrorOf("awarder")}>
          <Input
            value={awarder}
            invalid={fieldErrors.fieldErrorOf("awarder") !== undefined}
            onChange={(event) => setAwarder(event.target.value)}
            data-testid="awards-form-awarder"
          />
        </Field>
      </div>
    </EntryFormShell>
  );
}

/**
 * Publications, projects, and volunteer work share the same two-field form.
 * The editor offers none of them as sections; the form serves the import
 * review's Edit & apply lane.
 */
export type ExtraSection = "publications" | "projects" | "volunteer";
/** Awards and links are the lazily opened sections the add row offers. */
type LazySection = "awards" | "links";
const EXTRA_FIELD_MAP = {
  publications: { title: "name" },
  projects: { title: "name" },
  volunteer: { title: "organization" },
} as const satisfies Record<ExtraSection, { title: string }>;

type ExtraEntry = Record<string, unknown>;

/**
 * Section-specific title placeholders: volunteer stores an organization while
 * the other two sections store a title. Keys are intentionally literal per
 * `docs/i18n.md`.
 */
function extraPlaceholders(t: TFunction): Record<ExtraSection, { title: string }> {
  return {
    publications: {
      title: t("profile:editor.field.extraPlaceholder.publications.title"),
    },
    projects: {
      title: t("profile:editor.field.extraPlaceholder.projects.title"),
    },
    volunteer: {
      title: t("profile:editor.field.extraPlaceholder.volunteer.title"),
    },
  };
}

export function ExtraEntryForm(props: EntryFormProps<ExtraEntry> & { section: ExtraSection }) {
  const { section, initial, onClose } = props;
  const { t } = useTranslation("profile");
  const keys = EXTRA_FIELD_MAP[section];
  const placeholders = extraPlaceholders(t)[section];
  const [title, setTitle] = useState((initial?.[keys.title] as string | undefined) ?? "");
  const [url, setUrl] = useState((initial?.url as string | undefined) ?? "");
  const { intent, submitEntry } = useEntrySubmit(section, props);
  const fieldErrors = splitFieldErrors(intent.failure, section, [keys.title, "url"]);
  const titleLive = useLiveRequiredError(title);
  const titleError = titleLive.error ?? fieldErrors.fieldErrorOf(keys.title);
  return (
    <EntryFormShell
      testId={`${section}-form`}
      submitLabel={initial === undefined ? t("editor.entry.add") : t("editor.entry.save")}
      busy={intent.busy}
      failure={fieldErrors.residual}
      fieldTargets={{
        [keys.title]: `${section}-form-title`,
        url: `${section}-form-url`,
      }}
      onSubmit={() => submitEntry(prune({ ...initial, [keys.title]: title, url }))}
      onCancel={onClose}
    >
      <Field
        label={t("editor.field.extraTitle")}
        required={isRequiredProfileField(section, keys.title)}
        error={titleError}
      >
        <Input
          value={title}
          invalid={titleError !== undefined}
          onChange={(event) => {
            titleLive.markEdited();
            setTitle(event.target.value);
          }}
          placeholder={placeholders.title}
          data-testid={`${section}-form-title`}
        />
      </Field>
      <Field label={t("editor.field.link")} error={fieldErrors.fieldErrorOf("url")}>
        <Input
          value={url}
          invalid={fieldErrors.fieldErrorOf("url") !== undefined}
          onChange={(event) => setUrl(event.target.value)}
          data-testid={`${section}-form-url`}
        />
      </Field>
    </EntryFormShell>
  );
}

/**
 * Adopt the server value into local state only when it changes across renders
 * (Apply as is or an out-of-band write); an unchanged value never touches
 * in-progress typing. A changed value replaces even a dirty field — the apply
 * click is the newer explicit intent, and keeping stale text would let the
 * next save silently roll the applied value back.
 *
 * The one exception is the re-read after a refused save: a field
 * the person had typed in keeps the typed text (`keepTyped`), because the save
 * now sends the re-read value as what the form opened on, so pressing again
 * writes the typed text knowingly rather than rolling anything back silently.
 */
function useServerValueSync(
  serverValue: string,
  setLocal: (value: string) => void,
  keepTyped: { current: boolean },
): void {
  const lastObservedRef = useRef(serverValue);
  useEffect(() => {
    if (lastObservedRef.current !== serverValue) {
      lastObservedRef.current = serverValue;
      if (keepTyped.current) return;
      setLocal(serverValue);
    }
  }, [serverValue, setLocal, keepTyped]);
}

/**
 * The verified contact channels, mirrored read-only beside the name (D-048 → D-076): one row
 * per item that exists in the sharing world (D-006),
 * each the settings identity row's grammar — label + value + one quiet chip —
 * and no form control, because the editing home stays the account settings
 * (D-011). The block carries no link to settings: the door is the shell's
 * avatar menu (`shell/context-menu.tsx`, D-076). Nothing here reaches the
 * `update-basics` payload or the document.
 */
function BasicsContacts({ contacts }: { contacts: OwnContacts }) {
  const { t } = useTranslation("profile");
  const rows = (["email", "phone"] as const).filter((subject) => contacts[subject] !== null);
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col" data-testid="basics-contacts">
      {rows.map((subject) => (
        <div
          key={subject}
          className="flex flex-wrap items-center gap-x-4 gap-y-1 border-border-soft border-t py-3 first:border-t-0"
          data-testid={`basics-contacts-${subject}`}
        >
          <span className="min-w-48 flex-1">
            <span className="block font-semibold text-body text-fg">
              {subject === "email"
                ? t("editor.contacts.emailLabel")
                : t("editor.contacts.phoneLabel")}
            </span>
            <span
              className="block truncate text-fg-muted text-meta"
              data-testid={`basics-contacts-${subject}-value`}
            >
              {contacts[subject]}
            </span>
          </span>
          <Chip tier="confirmed">{t("editor.contacts.verified")}</Chip>
        </div>
      ))}
    </div>
  );
}

/** Basics keeps one local save through the `update-basics` intent. */
function BasicsCard({
  basics,
  version,
  contacts,
  summaryDraft = null,
  labelDraft = null,
  nameDraft = null,
}: {
  basics: CandidateProfile["basics"];
  version: number;
  /** The verified contact channels mirrored beside the name. */
  contacts: OwnContacts;
  /** Edit & apply prefill from the import summary card. */
  summaryDraft?: { value: string; sourceIds: string[] } | null;
  /** Edit & apply prefill from the import headline card. */
  labelDraft?: { value: string; sourceIds: string[] } | null;
  /** Edit & apply prefill from the import name card. */
  nameDraft?: { value: string; sourceIds: string[] } | null;
}) {
  const { t } = useTranslation("profile");
  const [name, setName] = useState(nameDraft?.value ?? basics.name ?? "");
  const [label, setLabel] = useState(labelDraft?.value ?? basics.label ?? "");
  const [summary, setSummary] = useState(summaryDraft?.value ?? basics.summary ?? "");
  // Prefill (and re-prefill) whenever the review card hands a draft over; the
  // user edits freely from that seed before saving.
  useEffect(() => {
    if (summaryDraft !== null) setSummary(summaryDraft.value);
  }, [summaryDraft]);
  useEffect(() => {
    if (labelDraft !== null) setLabel(labelDraft.value);
  }, [labelDraft]);
  useEffect(() => {
    if (nameDraft !== null) setName(nameDraft.value);
  }, [nameDraft]);
  // Apply as is (and any other server-side write) lands here via revalidation.
  const keepName = useRef(false);
  const keepLabel = useRef(false);
  const keepSummary = useRef(false);
  useServerValueSync(basics.name ?? "", setName, keepName);
  useServerValueSync(basics.label ?? "", setLabel, keepLabel);
  useServerValueSync(basics.summary ?? "", setSummary, keepSummary);
  // The re-read a refusal asked for has landed (a new loader value): the
  // fields above kept their typed text through it, and later server values
  // land again as usual.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the loader value's identity is the re-read signal.
  useEffect(() => {
    keepName.current = false;
    keepLabel.current = false;
    keepSummary.current = false;
  }, [basics]);
  const intent = useProfileIntent({
    scope: "basics",
    onOk: () => toast({ title: t("editor.toast.saved") }),
    onFailure: (failure) => {
      if (!isConflictFailure(failure)) return;
      // Hold through the re-read only what the person typed: an untouched
      // field takes the re-read value, so it stays what the form opened on.
      keepName.current = name !== (basics.name ?? "");
      keepLabel.current = label !== (basics.label ?? "");
      keepSummary.current = summary !== (basics.summary ?? "");
    },
  });
  const dirtyState = useProfileDirtyState();
  const fieldErrors = splitFieldErrors(intent.failure, "basics", ["name", "label", "summary"]);
  // The name is document-optional and carries no required marker: the one rule is the save
  // choke's "a basics write cannot drop
  // a STORED name", so clearing a saved name lands here as the inline field
  // error. No live required feedback — the server stays the only gate.
  const nameError = fieldErrors.fieldErrorOf("name");
  // Beautify changes controlled client state only; the explicit save commits.
  const rewrite = useRewriteField({
    field: "basics.summary",
    value: summary,
    onReplace: (next) => {
      dirtyState?.markDirty("basics");
      setSummary(next);
    },
    action: "/profile",
  });
  const summaryId = useId();
  const summaryCountId = useId();
  const summaryErrorId = useId();
  const summaryRemainingChars = BASICS_SUMMARY_MAX_LENGTH - summary.length;
  // No maxLength attribute: it cannot stop programmatic sets (beautify output,
  // legacy values), so the over state renders and blocks the save instead.
  const summaryOver = summaryRemainingChars < 0;
  const summaryError = fieldErrors.fieldErrorOf("summary");
  return (
    <section
      className={SECTION_CLASSES}
      id="section-basics"
      data-testid="section-basics"
      data-profile-dirty-scope="basics"
    >
      <div className={SECTION_HEAD_CLASSES}>
        <h2 className={SECTION_TITLE_CLASSES}>{t("editor.section.basics")}</h2>
        {/* A nameless profile (sign-up collects no name) shows as
            unconfirmed — the chip is the nudge toward manual name entry. */}
        <SectionStatusChip
          hasDraft={false}
          confirmed={basics.name !== undefined}
          editingScopes={["basics"]}
          testId="section-basics"
        />
      </div>
      <IntentFailureBanner
        failure={fieldErrors.residual}
        testId="basics"
        fieldTargets={{
          name: "basics-name",
          label: "basics-label",
          summary: "basics-summary",
        }}
      />
      <BasicsContacts contacts={contacts} />
      <Field
        label={t("editor.field.name")}
        required={isRequiredProfileField("basics", "name")}
        error={nameError}
      >
        <Input
          value={name}
          readOnly={intent.busy}
          invalid={nameError !== undefined}
          autoComplete="name"
          onChange={(event) => setName(event.target.value)}
          data-testid="basics-name"
        />
      </Field>
      <Field label={t("editor.field.label")} error={fieldErrors.fieldErrorOf("label")}>
        <Input
          value={label}
          readOnly={intent.busy}
          invalid={fieldErrors.fieldErrorOf("label") !== undefined}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={t("editor.field.labelPlaceholder")}
          data-testid="basics-label"
        />
      </Field>
      {/* Links is the sole URL editor; the save payload preserves its URL explicitly. */}
      {/*
       * Keep the beautify pill outside the label to avoid nested interactive
       * content, so this field wires `htmlFor` directly instead of using Field.
       * The row wraps: where the label and the pill do not fit on one line
       * the pill moves below the label, on the left, and stays one line (D-324).
       */}
      <div>
        <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
          <label htmlFor={summaryId} className="text-fg-muted text-meta">
            {t("editor.field.summary")}
          </label>
          <RewriteButton
            control={{ ...rewrite, disabled: rewrite.disabled || intent.busy }}
            testId="basics-summary-beautify"
          />
        </div>
        <Textarea
          id={summaryId}
          value={summary}
          invalid={summaryOver || summaryError !== undefined}
          onChange={(event) => setSummary(event.target.value)}
          // Prevent in-flight typing from being silently overwritten by the
          // returned rewrite; undo can restore only the submitted value.
          readOnly={intent.busy || rewrite.busy}
          // Outside Field, nothing associates the count and the reason with the
          // control — without this a screen reader announces only "invalid".
          aria-describedby={
            summaryError === undefined ? summaryCountId : `${summaryCountId} ${summaryErrorId}`
          }
          data-testid="basics-summary"
        />
        {summaryOver ? (
          <span
            id={summaryCountId}
            className="mt-1 block text-error-text text-sub"
            data-testid="basics-summary-over"
          >
            {t("editor.summaryOver", { over: -summaryRemainingChars })}
          </span>
        ) : (
          <span
            id={summaryCountId}
            className="mt-1 block text-fg-faint text-sub"
            data-testid="basics-summary-remaining"
          >
            {t("editor.summaryRemaining", { remaining: summaryRemainingChars })}
          </span>
        )}
        {summaryError !== undefined ? (
          <span
            id={summaryErrorId}
            className="mt-1 block text-error-text text-sub"
            data-testid="basics-summary-error"
          >
            {summaryError}
          </span>
        ) : null}
      </div>
      <div>
        <Button
          variant="solid"
          size="sm"
          busy={intent.busy}
          disabled={intent.busy || rewrite.busy || summaryOver}
          onClick={() => {
            const storedName = name.trim();
            intent.submit({
              _action: "update-basics",
              // Carry only canonical profile fields. Auth-owned identity data is
              // never accepted from this editor payload.
              basics: JSON.stringify(
                prune({
                  name: storedName === "" ? undefined : storedName,
                  label,
                  summary,
                  url: basics.url,
                  location: basics.location,
                  profiles: basics.profiles,
                }),
              ),
              // What the form opened on: only the fields changed
              // from it are written onto the latest basics.
              base: JSON.stringify(basics),
              expectedVersion: String(version),
              // Saving with a review-card prefill consumes the draft on every
              // holding source.
              ...(summaryDraft !== null && {
                importSummarySourceIds: JSON.stringify(summaryDraft.sourceIds),
              }),
              ...(labelDraft !== null && {
                importLabelSourceIds: JSON.stringify(labelDraft.sourceIds),
              }),
              ...(nameDraft !== null && {
                importNameSourceIds: JSON.stringify(nameDraft.sourceIds),
              }),
            });
          }}
          data-testid="basics-save"
        >
          {t("editor.save")}
        </Button>
      </div>
    </section>
  );
}

// Current salary is edited under `/conditions`. This editor has no
// negotiation card; settings navigation owns access to preference fields.

export function ProfileEditor({
  profile,
  version,
  contacts,
  verification,
  draftSections = [],
  summaryDraft = null,
  labelDraft = null,
  nameDraft = null,
}: {
  profile: CandidateProfile;
  version: number;
  /** The verified contact channels the loader mirrors into the basics card — required, so a loader that forgets them is red at the type. */
  contacts: OwnContacts;
  /** Derived badges for ANNOTATED claims, keyed by claim path. */
  verification?: Record<string, ClaimTrustBadge>;
  /** Edit & apply prefill for the basics summary. */
  summaryDraft?: { value: string; sourceIds: string[] } | null;
  /** Edit & apply prefill for the basics headline. */
  labelDraft?: { value: string; sourceIds: string[] } | null;
  /** Edit & apply prefill for the basics name. */
  nameDraft?: { value: string; sourceIds: string[] } | null;
  /** Sections with unconfirmed import drafts, derived by the loader for status chips. */
  draftSections?: readonly EntrySection[];
}) {
  const { t, i18n } = useTranslation("profile");
  // Tracks lazily opened awards and links. Interests, publications, projects,
  // and volunteer work remain supported by the contract and import path but
  // are not offered as manually added sections.
  const [openedExtras, setOpenedExtras] = useState<readonly LazySection[]>([]);
  // Combine loader import state with client rewrite state so the work status chip
  // reports any pending draft.
  const [workRewritePending, setWorkRewritePending] = useState(false);
  // Every section renders: the profile is the person's own, and no employer
  // setting shapes this surface.
  const awardsVisible =
    (profile.awards ?? []).length > 0 ||
    openedExtras.includes("awards") ||
    draftSections.includes("awards");
  const linksVisible =
    profile.basics.url !== undefined ||
    (profile.basics.profiles ?? []).length > 0 ||
    openedExtras.includes("links");
  const hiddenExtras: readonly LazySection[] = [
    ...(linksVisible ? [] : (["links"] as const)),
    ...(awardsVisible ? [] : (["awards"] as const)),
  ];
  const extraLabels: Record<LazySection, string> = {
    links: t("editor.section.links"),
    awards: t("editor.section.awards"),
  };
  const editingScopesOf: Partial<Record<EntrySection, readonly string[]>> = {
    work: ["work-form", "work-rewrite-instruction", "work-rewrite-drafts"],
    skills: ["skills-form", "skills-bulk"],
    education: ["education-form"],
    certificates: ["certificates-form"],
    languages: ["languages-form"],
    awards: ["awards-form"],
  };
  /** Status precedence is editing, pending draft, confirmed content, then empty. */
  const statusChipOf = (section: EntrySection, count: number, extraDraft = false) => (
    <SectionStatusChip
      hasDraft={draftSections.includes(section) || extraDraft}
      confirmed={count > 0}
      editingScopes={editingScopesOf[section] ?? []}
      testId={`section-${section}`}
    />
  );

  return (
    <ProfileDirtyBoundary>
      <div className="flex flex-col gap-3">
        <BasicsCard
          basics={profile.basics}
          version={version}
          contacts={contacts}
          summaryDraft={summaryDraft}
          labelDraft={labelDraft}
          nameDraft={nameDraft}
        />
        <WorkSection
          entries={profile.work ?? []}
          version={version}
          verification={verification}
          statusChip={statusChipOf("work", (profile.work ?? []).length, workRewritePending)}
          onRewriteDraftChange={setWorkRewritePending}
        />
        {/*
         * Skills use chips plus bulk input, while proficiency appears only during
         * editing. Core sections stay ordered work, skills, education,
         * certificates, languages, then links.
         */}
        <SkillsSection
          entries={profile.skills ?? []}
          version={version}
          verification={verification}
          statusChip={statusChipOf("skills", (profile.skills ?? []).length)}
          renderForm={(props) => (
            <SkillEntryForm
              {...props}
              version={version}
              // Sibling population = the section's OTHER entries; the edited
              // entry's own position is excluded so re-saving its initial
              // name (or a respelling of nothing but itself) passes.
              siblingSkillKeys={(profile.skills ?? [])
                .filter((_, at) => at !== props.index)
                .map((entry) => normalizeSkillTerm(entry.name))}
            />
          )}
        />
        <EntryListSection<EducationEntry>
          section="education"
          title={t("editor.section.education")}
          entries={profile.education ?? []}
          testId="education"
          version={version}
          claimPathPrefix="/education"
          verification={verification}
          statusChip={statusChipOf("education", (profile.education ?? []).length)}
          addLabel={
            (profile.education ?? []).length === 0
              ? t("editor.add.first")
              : t("editor.add.education")
          }
          labelOf={(entry) => entry.institution}
          renderDisplay={(entry) => (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className={ENTRY_TITLE_CLASSES}>{entry.institution}</span>
              {[entry.studyType, entry.area].some((part) => part !== undefined) ? (
                <span className={ENTRY_META_CLASSES}>
                  {[entry.studyType, entry.area]
                    .filter((part) => part !== undefined)
                    .join(t("editor.metaSeparator"))}
                </span>
              ) : null}
              {periodText(t, entry.startDate, entry.endDate) === undefined ? null : (
                <span className="text-fg-faint text-sub">
                  {periodText(t, entry.startDate, entry.endDate)}
                </span>
              )}
            </div>
          )}
          renderForm={(props) => <EducationEntryForm {...props} version={version} />}
        />
        <EntryListSection<Certificate>
          section="certificates"
          title={t("editor.section.certificates")}
          entries={profile.certificates ?? []}
          testId="certificates"
          version={version}
          claimPathPrefix="/certificates"
          verification={verification}
          statusChip={statusChipOf("certificates", (profile.certificates ?? []).length)}
          addLabel={t("editor.add.certificates")}
          labelOf={(entry) => entry.name}
          renderDisplay={(entry) => (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className={ENTRY_TITLE_CLASSES}>{entry.name}</span>
              {[entry.date, entry.issuer].some((part) => part !== undefined) ? (
                <span className={ENTRY_META_CLASSES}>
                  {[entry.date, entry.issuer]
                    .filter((part) => part !== undefined)
                    .join(t("editor.metaSeparator"))}
                </span>
              ) : null}
            </div>
          )}
          renderForm={(props) => (
            <CertificateEntryForm
              {...props}
              version={version}
              // Sibling population = the section's OTHER entries; the edited
              // entry's own position is excluded so re-saving its initial
              // name (or a respelling of nothing but itself) passes.
              siblingCertificateKeys={(profile.certificates ?? [])
                .filter((_, at) => at !== props.index)
                .map((entry) => normalizeSkillTerm(entry.name))}
            />
          )}
        />
        <EntryListSection<LanguageSkill>
          section="languages"
          title={t("editor.section.languages")}
          entries={profile.languages ?? []}
          testId="languages"
          version={version}
          claimPathPrefix="/languages"
          verification={verification}
          statusChip={statusChipOf("languages", (profile.languages ?? []).length)}
          addLabel={t("editor.add.languages")}
          labelOf={(entry) => languageName(entry.language, i18n.language)}
          renderDisplay={(entry) => {
            // ONE level per row: the common tier (ADR-0174).
            const tier = resolveLanguageTier(entry);
            return (
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className={ENTRY_TITLE_CLASSES}>
                  {languageName(entry.language, i18n.language)}
                </span>
                {tier !== undefined ? (
                  <span className={ENTRY_META_CLASSES}>
                    {languageFluencyLabels(i18n.language)[tier]}
                  </span>
                ) : null}
              </div>
            );
          }}
          renderForm={(props) => <LanguageEntryForm {...props} version={version} />}
        />
        {/* Links keep their slot before the entry-list lazy sections. */}
        {linksVisible ? <LinksSection basics={profile.basics} version={version} /> : null}
        {/*
         * Awards render when data exists or the user opens the section. Otherwise
         * the lazy-section control represents them.
         */}
        {awardsVisible ? (
          <EntryListSection<Award>
            section="awards"
            title={t("editor.section.awards")}
            entries={profile.awards ?? []}
            testId="awards"
            version={version}
            claimPathPrefix="/awards"
            verification={verification}
            statusChip={statusChipOf("awards", (profile.awards ?? []).length)}
            addLabel={t("editor.add.awards")}
            labelOf={(entry) => entry.title}
            renderDisplay={(entry) => (
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className={ENTRY_TITLE_CLASSES}>{entry.title}</span>
                {[entry.date, entry.awarder].some((part) => part !== undefined) ? (
                  <span className={ENTRY_META_CLASSES}>
                    {[entry.date, entry.awarder]
                      .filter((part) => part !== undefined)
                      .join(t("editor.metaSeparator"))}
                  </span>
                ) : null}
              </div>
            )}
            renderForm={(props) => <AwardEntryForm {...props} version={version} />}
            // Auto-open an empty form only after the user chooses the lazy-section
            // control. Import-draft visibility should lead to review, not manual entry.
            initiallyAdding={openedExtras.includes("awards") && (profile.awards ?? []).length === 0}
          />
        ) : null}
        {hiddenExtras.length > 0 ? (
          // Opening a lazy section reveals its empty state and removes its control.
          <div className="flex flex-wrap items-center gap-2" data-testid="add-section-row">
            {hiddenExtras.map((section) => (
              <Button
                key={section}
                variant="ghost"
                size="sm"
                onClick={() => setOpenedExtras((current) => [...current, section])}
                data-testid={`add-section-${section}`}
              >
                {t("editor.extras.addButton", { label: extraLabels[section] })}
              </Button>
            ))}
            <span className="text-fg-faint text-sub">{t("editor.extras.note")}</span>
          </div>
        ) : null}
      </div>
    </ProfileDirtyBoundary>
  );
}
