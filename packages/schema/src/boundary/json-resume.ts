import { z } from "zod";
import {
  type AvailabilityWindow,
  availabilityWindowSchema,
  type CandidateProfile,
  candidateProfileSchema,
  certificateSchema,
  type CurrentSalary,
  currentSalarySchema,
  desiredEmploymentTypesSchema,
  type EmploymentType,
  employmentTypeSchema,
  type LanguageSkill,
  languageSkillSchema,
  type RemoteWork,
  remoteWorkSchema,
  type SideJobDesire,
  sideJobDesireSchema,
  type SkillProficiency,
  skillProficiencySchema,
} from "../candidate";
import {
  type MobilityLevel,
  normalizeMobility,
  type Provenance,
  provenanceSchema,
} from "../capture";
import { countryCodeSchema, locationPreferenceSchema, regionCodeSchema } from "../location";
import { CANDIDATE_EDUCATION_LEVELS, type CandidateEducationLevel } from "../education-catalog";
import { LANGUAGE_FLUENCY_LABELS } from "../language-fluency";
import { type JpExtensionFieldName, jpExtensionFields } from "../extension-namespace";
import {
  englishLanguageName,
  normalizeLanguageEntry,
  normalizeLanguageName,
} from "../language-catalog";
import {
  DESIRED_OCCUPATIONS_CEILING,
  type DesiredOccupation,
  occupationListSchema,
} from "../occupation";
import { type DesiredOfficeFrequency, desiredOfficeFrequencySchema } from "../office-frequency";
import { type DesiredSalaryRow, desiredSalariesSchema } from "../salary-rows";
import {
  CANDIDATE_PROFILE_VERSION,
  schemaVersionSchema,
  schemaVersionV2Schema,
  schemaVersionV3Schema,
  schemaVersionV4Schema,
} from "../version";

/**
 * JSON Resume boundary projectors (ADR-0065).
 *
 * JSON Resume is an I/O format, not the contract. Import parses through the lenient runtime mirror below and
 * finishes with the strict `candidateProfileSchema.parse`; "documented-lossy" means exactly this three-tier
 * boundary:
 *
 * 1. **Field drop** (silent): standard fields the canonical profile deliberately does not model — `references` (third-party testimony, deliberately dropped because testimony cannot ride the candidate's self-authored document; research 07 §9), `basics.email` (identity belongs to candidate auth; self-export may project it separately), `basics.image` (a face-photo URL is a protected-attribute proxy; adopting it would cut against ADR-0093's indirect-discrimination posture), `meta` (document metadata, not profile data — `x_matchwire.schemaVersion` already carries the version), `work[].description` (the employer's blurb, not a claim about the candidate), free-text `skills[].level` / `languages[].fluency` / `work[].location` (the canonical contract uses a typed location instead), `basics.location` address/city/postalCode (PII minimization) — plus non-ISO-code `basics.location` values and contradictory code pairs, and optional extension strings that trim to empty (department/team via `normalizeOptional`).
 * 2. **Entry drop** (silent): an entry whose canonical-minimum key is **structurally absent** (`undefined`) — work without `name` or `position`, education without `institution`, skill/certificate/ publication/project/interest without `name`, award without `title`, volunteer without `organization`, profile without `network`. Exactly this; nothing else drops an entry. Section-local exception by design: a `languages` entry (standard section OR the `x_matchwire` copy, whose historical exports carried free-text names) whose `language` is absent, blank, or maps to no code in the closed vocabulary (ADR-0174 — codes, English names, curated aliases) is dropped.
 * 3. **Whole-import rejection** (`ZodError`): mirror-level shape errors and any invalid value inside `x_matchwire` (our namespace parses with the canonical sub-schemas) — and any **present** mapped standard value the strict final parse refuses: non-ISO-8601 dates (`endDate: "Present"`), a non-URL `url`, and present-but-whitespace-only required keys, which pass the `undefined`-only entry guard, trim to `""`, and fail `TRIMMED_NON_EMPTY_PATTERN`.
 *
 * Rejection-not-repair is deliberate (ADR-0073): the AI caller reads the `ZodError`, fixes the document, and
 * retries. Dropping invalid *values* per field (e.g. tolerating `endDate: "Present"` by dropping the date) is a
 * deferred import-success-rate vs data-fidelity tradeoff — intended behavior, not an oversight.
 *
 * Export writes standard JSON Resume fields (including education / certificates / awards / basics.profiles, the
 * structured basics.location countryCode/region, the standard `languages` section — a derived display copy
 * dual-written alongside the authoritative `x_matchwire.languages` — and publications / projects / volunteer /
 * interests plus work/education `url`, all on their standard slots with per-entry `x_matchwire` carrying
 * provenance only) plus matchwire data under the single `x_matchwire` namespace key (top-level and per entry —
 * work entries carry department/team and the `current` ongoing flag there, education entries carry the
 * structured `level` and `current` there, and
 * certificate entries carry expiration date/credential number there; no standard field exists for any).
 *
 * The boundary reference artifact is the vendored, pinned `@jsonresume/schema` v1.2.1 `schema.json`
 * (`vendor/`); it is a test-time oracle for export correctness only — no runtime JSON Schema validator.
 */

const entryExtensionMirror = z
  .looseObject({
    provenance: provenanceSchema.optional(),
    proficiency: skillProficiencySchema.optional(),
  })
  .optional();

/**
 * Work entries additionally carry department/team and employment type/workplace type/work location/side-job flag
 * under `x_matchwire` — JSON Resume has no standard field for any of them (the standard `location` slot is
 * human free text, not a typed region code). These extension fields are ours, so they parse with the canonical
 * sub-schemas: invalid values throw.
 */
const workExtensionMirror = z
  .looseObject({
    provenance: provenanceSchema.optional(),
    department: z.string().optional(),
    team: z.string().optional(),
    employmentType: employmentTypeSchema.optional(),
    workplaceType: remoteWorkSchema.optional(),
    location: regionCodeSchema.optional(),
    sideJob: z.boolean().optional(),
    current: z.boolean().optional(),
  })
  .optional();

const workMirror = z.looseObject({
  name: z.string().optional(),
  position: z.string().optional(),
  /** JSON Resume free-text location — dropped on import (documented-lossy). */
  location: z.string().optional(),
  url: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  summary: z.string().optional(),
  highlights: z.array(z.string()).optional(),
  x_matchwire: workExtensionMirror,
});

/**
 * Education entries additionally carry the structured `level` under
 * `x_matchwire` — the standard `studyType` slot stays the raw verbatim
 * wording (ADR-0176), and JSON Resume has no structured-level field. Ours,
 * so it parses with the canonical vocabulary: invalid values throw.
 */
const educationExtensionMirror = z
  .looseObject({
    provenance: provenanceSchema.optional(),
    level: z.enum(CANDIDATE_EDUCATION_LEVELS).optional(),
    current: z.boolean().optional(),
  })
  .optional();

const educationMirror = z.looseObject({
  institution: z.string().optional(),
  url: z.string().optional(),
  area: z.string().optional(),
  studyType: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  score: z.string().optional(),
  courses: z.array(z.string()).optional(),
  x_matchwire: educationExtensionMirror,
});

const publicationMirror = z.looseObject({
  name: z.string().optional(),
  publisher: z.string().optional(),
  releaseDate: z.string().optional(),
  url: z.string().optional(),
  summary: z.string().optional(),
  x_matchwire: entryExtensionMirror,
});

const projectMirror = z.looseObject({
  name: z.string().optional(),
  description: z.string().optional(),
  highlights: z.array(z.string()).optional(),
  keywords: z.array(z.string()).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  url: z.string().optional(),
  roles: z.array(z.string()).optional(),
  entity: z.string().optional(),
  type: z.string().optional(),
  x_matchwire: entryExtensionMirror,
});

const volunteerMirror = z.looseObject({
  organization: z.string().optional(),
  position: z.string().optional(),
  url: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  summary: z.string().optional(),
  highlights: z.array(z.string()).optional(),
  x_matchwire: entryExtensionMirror,
});

const interestMirror = z.looseObject({
  name: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  x_matchwire: entryExtensionMirror,
});

/**
 * Certificate entries additionally carry expiration date/credential number under `x_matchwire` — the standard
 * certificates entry has neither field. The extension fields are ours, so they parse with the canonical
 * sub-schemas (reused by reference from `certificateSchema`): invalid values throw.
 */
const certificateExtensionMirror = z
  .looseObject({
    provenance: provenanceSchema.optional(),
    expiresAt: certificateSchema.shape.expiresAt,
    credentialId: certificateSchema.shape.credentialId,
  })
  .optional();

const certificateMirror = z.looseObject({
  name: z.string().optional(),
  date: z.string().optional(),
  issuer: z.string().optional(),
  url: z.string().optional(),
  x_matchwire: certificateExtensionMirror,
});

const awardMirror = z.looseObject({
  title: z.string().optional(),
  date: z.string().optional(),
  awarder: z.string().optional(),
  summary: z.string().optional(),
  x_matchwire: entryExtensionMirror,
});

const socialProfileMirror = z.looseObject({
  network: z.string().optional(),
  username: z.string().optional(),
  url: z.string().optional(),
});

const skillMirror = z.looseObject({
  name: z.string().optional(),
  /** JSON Resume free-text level — dropped on import (documented-lossy). */
  level: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  x_matchwire: entryExtensionMirror,
});

const languageMirror = z.looseObject({
  language: z.string().optional(),
  /** JSON Resume free-text fluency — dropped on import (documented-lossy). */
  fluency: z.string().optional(),
});

/**
 * Legacy-tolerant mirror of `x_matchwire.languages`: the authoritative copy
 * historically carried free-text names, so import normalizes `language` onto
 * the coded vocabulary (ADR-0174) and drops an entry the vocabulary cannot
 * own — the same documented-lossy entry drop as the standard section. The
 * level values are ours and stay strict (invalid values throw). The retired
 * `cefr`/`jlpt` keys of majors 1–2 are accepted here and folded onto
 * `fluency` by the upcaster (`normalizeLanguageEntry`, highest projected
 * rung; an explicit `fluency` wins) — the 3.0.0 contract has no such key.
 */
const extensionLanguageMirror = z.looseObject({
  // unbounded-string: lenient legacy mirror — the name→code normalization right after either heals the value onto a code or drops the entry (documented-lossy), so no free text survives to storage.
  language: z.string().optional(),
  fluency: languageSkillSchema.shape.fluency,
  cefr: z.enum(["A1", "A2", "B1", "B2", "C1", "C2"]).optional(),
  jlpt: z.enum(["N5", "N4", "N3", "N2", "N1"]).optional(),
  provenance: provenanceSchema.optional(),
});

/**
 * The retired single desired-salary range of majors 1–2 (`x_matchwire.desiredSalary`), accepted at this
 * boundary only: the upcaster folds it onto one `desiredSalaries` row with the retired read-through rules —
 * YEAR verbatim, MONTH ×12, HOUR or a min-less value yields no row — and only when the document carries no
 * `desiredSalaries` of its own (the rows are the one spelling and win). Never stored, never exported.
 */
const retiredDesiredSalaryMirror = z.looseObject({
  // unbounded-string: the regex below fixes the length at three letters
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default("JPY"),
  min: z.number().int().nonnegative().optional(),
  max: z.number().int().nonnegative().optional(),
  unit: z.enum(["YEAR", "MONTH", "HOUR"]).default("YEAR"),
});

const profileExtensionMirror = z
  .looseObject({
    // JSON Resume is the one external old-major carrier. Accept v1–v3 at
    // this boundary only; the projection below upcasts them (retired keys
    // folded, version raised) before the strict v4 parse. An old-major
    // occupation entry (the two-state shape) is not upcast: resolving a word
    // to a row needs the database, and this boundary is pure.
    schemaVersion: z
      .union([
        schemaVersionSchema,
        schemaVersionV2Schema,
        schemaVersionV3Schema,
        schemaVersionV4Schema,
      ])
      .optional(),
    desiredSalary: retiredDesiredSalaryMirror.optional(),
    desiredSalaries: desiredSalariesSchema.optional(),
    currentSalary: currentSalarySchema.optional(),
    // The old majors spelled retired intent values here (side-job kinds,
    // open_to_info, ready_to_move); `normalizeMobility` folds the known ones
    // and the strict parse rejects the rest.
    // unbounded-string: a foreign document's token, folded or rejected on import
    mobility: z.string().optional(),
    languages: z.array(extensionLanguageMirror).optional(),
    desiredLocations: z.array(locationPreferenceSchema).optional(),
    sideJobDesire: sideJobDesireSchema.optional(),
    openToWork: z.boolean().optional(),
    availability: availabilityWindowSchema.optional(),
    desiredOccupations: occupationListSchema(DESIRED_OCCUPATIONS_CEILING).optional(),
    desiredOfficeFrequency: desiredOfficeFrequencySchema.optional(),
    desiredEmploymentTypes: desiredEmploymentTypesSchema.optional(),
  })
  .optional();

/**
 * Lenient runtime mirror of the vendored JSON Resume schema (the subset we
 * map): everything optional, unknown keys pass through and are then dropped
 * by the mapping. Fields inside the `x_matchwire` namespace are ours, so they
 * parse with the canonical sub-schemas.
 */
const jsonResumeMirror = z.looseObject({
  basics: z
    .looseObject({
      name: z.string().optional(),
      label: z.string().optional(),
      /** Identity is auth-owned; valid, malformed, and non-string values are all ignored on import. */
      email: z.unknown().optional(),
      summary: z.string().optional(),
      url: z.string().optional(),
      /**
       * Standard structured slot; countryCode/region are free strings in the
       * standard, so import adopts only ISO-code-shaped values
       * (documented-lossy). `address`/`city`/`postalCode` pass
       * through here and are then dropped by the mapping.
       */
      location: z
        .looseObject({
          countryCode: z.string().optional(),
          region: z.string().optional(),
        })
        .optional(),
      profiles: z.array(socialProfileMirror).optional(),
    })
    .optional(),
  work: z.array(workMirror).optional(),
  volunteer: z.array(volunteerMirror).optional(),
  education: z.array(educationMirror).optional(),
  skills: z.array(skillMirror).optional(),
  languages: z.array(languageMirror).optional(),
  certificates: z.array(certificateMirror).optional(),
  awards: z.array(awardMirror).optional(),
  publications: z.array(publicationMirror).optional(),
  projects: z.array(projectMirror).optional(),
  interests: z.array(interestMirror).optional(),
  x_matchwire: profileExtensionMirror,
});

/** Drop keys whose value is `undefined` (keeps parsed documents lean). */
function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Project the JP first-class fields through the locked `jpExtensionFields`
 * mapping table. This is the ONE field list, so a later JP field
 * added to the table flows into import and export without re-enumeration
 * here. Absent fields come through as `undefined` and are dropped by
 * {@link compact}.
 */
function pickJpExtensionFields<S extends Partial<Record<JpExtensionFieldName, unknown>>>(
  source: S | undefined,
): { [K in JpExtensionFieldName]: S[K] | undefined } {
  return Object.fromEntries(
    (Object.keys(jpExtensionFields) as JpExtensionFieldName[]).map((name) => [
      name,
      source?.[name],
    ]),
  ) as { [K in JpExtensionFieldName]: S[K] | undefined };
}

/**
 * Import a JSON Resume-shaped document into the canonical profile.
 * Documented-lossy per the module docstring's three-tier boundary: unmapped
 * standard fields drop silently; an entry drops **only** when its
 * canonical-minimum key is structurally absent (`undefined`). Everything
 * else — shape errors, invalid `x_matchwire` values, and any mapped standard
 * value the strict final `candidateProfileSchema.parse` refuses
 * (`endDate: "Present"`, a whitespace-only `work[].name`) — rejects the whole
 * import with `ZodError`; the AI caller fixes the document and retries
 * (ADR-0073). `basics.email` is intentionally unmapped and therefore ignored
 * whether valid or malformed. Value-invalid mapped entries never degrade
 * gracefully.
 */
export function fromJsonResume(input: unknown): CandidateProfile {
  const resume = jsonResumeMirror.parse(input);
  const extension = resume.x_matchwire;

  const work = resume.work?.flatMap((entry) => {
    if (entry.name === undefined || entry.position === undefined) return [];
    return [
      compact({
        name: entry.name.trim(),
        position: entry.position.trim(),
        department: normalizeOptional(entry.x_matchwire?.department),
        team: normalizeOptional(entry.x_matchwire?.team),
        startDate: entry.startDate,
        endDate: entry.endDate,
        summary: entry.summary,
        highlights: entry.highlights,
        employmentType: entry.x_matchwire?.employmentType,
        workplaceType: entry.x_matchwire?.workplaceType,
        location: entry.x_matchwire?.location,
        sideJob: entry.x_matchwire?.sideJob,
        current: entry.x_matchwire?.current,
        url: entry.url,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  const education = resume.education?.flatMap((entry) => {
    if (entry.institution === undefined) return [];
    return [
      compact({
        institution: entry.institution.trim(),
        area: entry.area,
        studyType: entry.studyType,
        level: entry.x_matchwire?.level,
        startDate: entry.startDate,
        endDate: entry.endDate,
        current: entry.x_matchwire?.current,
        score: entry.score,
        courses: entry.courses,
        url: entry.url,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  const publications = resume.publications?.flatMap((entry) => {
    if (entry.name === undefined) return [];
    return [
      compact({
        name: entry.name.trim(),
        publisher: entry.publisher,
        releaseDate: entry.releaseDate,
        url: entry.url,
        summary: entry.summary,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  const projects = resume.projects?.flatMap((entry) => {
    if (entry.name === undefined) return [];
    return [
      compact({
        name: entry.name.trim(),
        description: entry.description,
        highlights: entry.highlights,
        keywords: entry.keywords,
        startDate: entry.startDate,
        endDate: entry.endDate,
        url: entry.url,
        roles: entry.roles,
        entity: entry.entity,
        type: entry.type,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  const volunteer = resume.volunteer?.flatMap((entry) => {
    if (entry.organization === undefined) return [];
    return [
      compact({
        organization: entry.organization.trim(),
        position: entry.position,
        url: entry.url,
        startDate: entry.startDate,
        endDate: entry.endDate,
        summary: entry.summary,
        highlights: entry.highlights,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  const interests = resume.interests?.flatMap((entry) => {
    if (entry.name === undefined) return [];
    return [
      compact({
        name: entry.name.trim(),
        keywords: entry.keywords,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  const skills = resume.skills?.flatMap((entry) => {
    if (entry.name === undefined) return [];
    return [
      compact({
        name: entry.name.trim(),
        proficiency: entry.x_matchwire?.proficiency,
        keywords: entry.keywords,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  const certificates = resume.certificates?.flatMap((entry) => {
    if (entry.name === undefined) return [];
    return [
      compact({
        name: entry.name.trim(),
        date: entry.date,
        expiresAt: entry.x_matchwire?.expiresAt,
        issuer: entry.issuer,
        credentialId: entry.x_matchwire?.credentialId,
        url: entry.url,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  const awards = resume.awards?.flatMap((entry) => {
    if (entry.title === undefined) return [];
    return [
      compact({
        title: entry.title.trim(),
        date: entry.date,
        awarder: entry.awarder,
        summary: entry.summary,
        provenance: entry.x_matchwire?.provenance,
      }),
    ];
  });

  // Key-level precedence: a present `x_matchwire.languages` (even
  // `[]`) is authoritative and the standard section is ignored wholesale
  // (foreign edits to the derived display copy must not corrupt structured
  // data). Both arms normalize the name onto the coded vocabulary
  // (codes, English names, curated aliases) and drop an entry it cannot own
  // (documented-lossy); the extension arm also folds the retired
  // `cefr`/`jlpt` of an old-major document onto `fluency`
  // (`normalizeLanguageEntry`). Standard-only (foreign) free-text `fluency`
  // is dropped (documented-lossy) and never parsed back — even a string
  // matching our own derived format.
  const languages =
    extension?.languages?.flatMap((entry) => {
      const raw = normalizeOptional(entry.language);
      if (raw === undefined) return [];
      const normalized = normalizeLanguageEntry(
        compact({
          language: raw,
          fluency: entry.fluency,
          cefr: entry.cefr,
          jlpt: entry.jlpt,
          provenance: entry.provenance,
        }),
      );
      return normalized === null ? [] : [normalized];
    }) ??
    resume.languages?.flatMap((entry) => {
      const raw = normalizeOptional(entry.language);
      const language = raw === undefined ? undefined : normalizeLanguageName(raw);
      return language === undefined ? [] : [{ language }];
    });

  const profiles = resume.basics?.profiles?.flatMap((entry) => {
    if (entry.network === undefined) return [];
    return [
      compact({
        network: entry.network.trim(),
        username: entry.username,
        url: entry.url,
      }),
    ];
  });

  // The upcaster for majors 1–2 (ADR-0065 D5): the retired single range
  // folds onto one row unless the document already carries rows, and a
  // retired mobility value moves onto sideJobDesire / its successor level.
  const jpFields = normalizeMobility(pickJpExtensionFields(extension));
  const desiredSalaries =
    extension?.desiredSalaries ?? retiredDesiredSalaryToRows(extension?.desiredSalary);

  return candidateProfileSchema.parse(
    compact({
      // A document on the current major keeps its own version; an older
      // major is raised to the version new profiles are written with.
      schemaVersion: extension?.schemaVersion?.startsWith("4.")
        ? extension.schemaVersion
        : CANDIDATE_PROFILE_VERSION,
      basics: compact({
        name: resume.basics?.name?.trim(),
        label: resume.basics?.label,
        summary: resume.basics?.summary,
        url: resume.basics?.url,
        location: importLocation(resume.basics?.location),
        profiles,
      }),
      work,
      education,
      skills,
      certificates,
      awards,
      publications,
      projects,
      volunteer,
      interests,
      // Table-driven; `languages` and `desiredSalaries` use the precedence
      // computed above, so they override the picked copies.
      ...jpFields,
      desiredSalaries,
      languages,
    }),
  );
}

/**
 * Convert a legacy salary range into one annual row. Keep YEAR amounts and
 * multiply MONTH amounts by 12. Omit the key for HOUR or a missing minimum
 * because neither gives an annual lower bound. Absence means no condition.
 */
function retiredDesiredSalaryToRows(
  legacy: z.infer<typeof retiredDesiredSalaryMirror> | undefined,
): DesiredSalaryRow[] | undefined {
  if (legacy === undefined || legacy.min === undefined || legacy.unit === "HOUR") return undefined;
  const factor = legacy.unit === "MONTH" ? 12 : 1;
  return [
    {
      currency: legacy.currency,
      min: legacy.min * factor,
      ...(legacy.max === undefined ? {} : { max: legacy.max * factor }),
      unit: "YEAR",
    },
  ];
}

/**
 * Import the standard `basics.location` (documented-lossy): the
 * standard slot is free text, so adopt `countryCode` iff it is an ISO 3166-1
 * alpha-2 code and `region` iff it is an ISO 3166-2 code — non-code values
 * (e.g. `region: "Tokyo"`, `countryCode: "japan"`) are standard free text we
 * cannot represent and are dropped, as are `address`/`city`/`postalCode`
 * (deliberately unmodeled, see `candidateBasicsSchema`). Two valid but
 * contradictory codes (prefix mismatch) drop the whole location.
 */
function importLocation(
  location: { countryCode?: string; region?: string } | undefined,
): { countryCode?: string; region?: string } | undefined {
  if (location === undefined) return undefined;
  const countryCode = countryCodeSchema.safeParse(location.countryCode).success
    ? location.countryCode
    : undefined;
  const region = regionCodeSchema.safeParse(location.region).success ? location.region : undefined;
  if (countryCode === undefined && region === undefined) return undefined;
  const hasContradictoryCodes =
    countryCode !== undefined && region !== undefined && !region.startsWith(`${countryCode}-`);
  if (hasContradictoryCodes) {
    return undefined;
  }
  return compact({ countryCode, region });
}

/** Trim an optional string; empty-after-trim becomes absent (documented-lossy). */
function normalizeOptional(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Derive the standard free-text `fluency` from the common tier: the rung's
 * English name from the ONE ladder the profile editor reads
 * (`language-fluency.ts`), absent when no tier is declared.
 * Display-only — the exact format is deliberately never parsed back on
 * import, so it can change without a migration.
 */
function deriveFluency(entry: LanguageSkill): string | undefined {
  return entry.fluency === undefined ? undefined : LANGUAGE_FLUENCY_LABELS.en[entry.fluency];
}

export interface JsonResumeEntryExtension {
  provenance: Provenance;
  proficiency?: SkillProficiency;
}

/**
 * Certificate entries carry expiration date / certification number in their extension (the standard certificates
 * entry has neither field).
 */
export interface JsonResumeCertificateExtension {
  provenance: Provenance;
  expiresAt?: string;
  credentialId?: string;
}

/**
 * Work entries carry department / team and employment type / work arrangement / location / side-job flag in
 * their extension because no standard field exists for any of them.
 */
export interface JsonResumeWorkExtension {
  provenance: Provenance;
  department?: string;
  team?: string;
  employmentType?: EmploymentType;
  workplaceType?: RemoteWork;
  location?: string;
  sideJob?: boolean;
  /** The ongoing-employment declaration — no standard JSON Resume field exists. */
  current?: boolean;
}

/**
 * Education entries carry the structured `level` in their extension because the standard `studyType` slot stays
 * the raw verbatim wording and JSON Resume has no structured-level field (ADR-0176).
 */
export interface JsonResumeEducationExtension {
  provenance: Provenance;
  level?: CandidateEducationLevel;
  /** The ongoing-enrollment declaration — no standard JSON Resume field exists. */
  current?: boolean;
}

export interface JsonResumeProfileExtension {
  schemaVersion: string;
  desiredSalaries?: DesiredSalaryRow[];
  currentSalary?: CurrentSalary;
  mobility?: MobilityLevel;
  languages?: LanguageSkill[];
  desiredLocations?: string[];
  sideJobDesire?: SideJobDesire;
  openToWork?: boolean;
  availability?: AvailabilityWindow;
  desiredOccupations?: DesiredOccupation[];
  desiredOfficeFrequency?: DesiredOfficeFrequency;
  desiredEmploymentTypes?: EmploymentType[];
}

/** JSON Resume document as exported by {@link toJsonResume}. */
export interface MatchwireJsonResume {
  basics: {
    /** Omit this key when the profile has no name. */
    name?: string;
    label?: string;
    email?: string;
    summary?: string;
    url?: string;
    /** Standard structured slot: ISO codes exactly as present canonically. */
    location?: { countryCode?: string; region?: string };
    profiles?: Array<{ network: string; username?: string; url?: string }>;
  };
  work?: Array<{
    name: string;
    position: string;
    url?: string;
    startDate?: string;
    endDate?: string;
    summary?: string;
    highlights?: string[];
    x_matchwire: JsonResumeWorkExtension;
  }>;
  volunteer?: Array<{
    organization: string;
    position?: string;
    url?: string;
    startDate?: string;
    endDate?: string;
    summary?: string;
    highlights?: string[];
    x_matchwire: JsonResumeEntryExtension;
  }>;
  education?: Array<{
    institution: string;
    url?: string;
    area?: string;
    studyType?: string;
    startDate?: string;
    endDate?: string;
    score?: string;
    courses?: string[];
    x_matchwire: JsonResumeEducationExtension;
  }>;
  skills?: Array<{
    name: string;
    keywords?: string[];
    x_matchwire: JsonResumeEntryExtension;
  }>;
  /**
   * Standard section, derived from the structured scales — a
   * display copy for standard consumers; `x_matchwire.languages` stays the
   * authoritative dual-written copy.
   */
  languages?: Array<{ language: string; fluency?: string }>;
  certificates?: Array<{
    name: string;
    date?: string;
    issuer?: string;
    url?: string;
    x_matchwire: JsonResumeCertificateExtension;
  }>;
  awards?: Array<{
    title: string;
    date?: string;
    awarder?: string;
    summary?: string;
    x_matchwire: JsonResumeEntryExtension;
  }>;
  publications?: Array<{
    name: string;
    publisher?: string;
    releaseDate?: string;
    url?: string;
    summary?: string;
    x_matchwire: JsonResumeEntryExtension;
  }>;
  projects?: Array<{
    name: string;
    description?: string;
    highlights?: string[];
    keywords?: string[];
    startDate?: string;
    endDate?: string;
    url?: string;
    roles?: string[];
    entity?: string;
    type?: string;
    x_matchwire: JsonResumeEntryExtension;
  }>;
  interests?: Array<{
    name: string;
    keywords?: string[];
    x_matchwire: JsonResumeEntryExtension;
  }>;
  x_matchwire: JsonResumeProfileExtension;
}

/** Auth-owned fields projected only at the self-export boundary. */
export interface JsonResumeExportOptions {
  email?: string;
}

/**
 * Export a canonical profile as JSON Resume: standard fields where they
 * exist, everything else under the single `x_matchwire` namespace key (per
 * the locked mapping table in `extension-namespace.ts`). Output validates
 * against the vendored JSON Resume schema. The round-trip is defined on the
 * STORED document (ADR-0065): for a stored profile `p`,
 * `fromJsonResume(toJsonResume(p))` is `p` as is; the self-export hands over
 * a profile whose occupation references carry the person's-language display
 * names (`x_matchwire.desiredOccupations[].name`), and that export returns
 * to the stored document through the save choke's strip,
 * `withOccupationNumbersOnly(fromJsonResume(toJsonResume(filled)))`. The
 * optional auth email is a boundary projection only and is deliberately
 * ignored by the import direction.
 */
export function toJsonResume(
  profile: CandidateProfile,
  options: JsonResumeExportOptions = {},
): MatchwireJsonResume {
  return compact({
    basics: compact({
      name: profile.basics.name,
      label: profile.basics.label,
      email: options.email === undefined ? undefined : z.email().parse(options.email),
      summary: profile.basics.summary,
      url: profile.basics.url,
      // Standard slot, exactly the present keys — no derivation.
      location:
        profile.basics.location === undefined
          ? undefined
          : compact({
              countryCode: profile.basics.location.countryCode,
              region: profile.basics.location.region,
            }),
      profiles: profile.basics.profiles?.map((entry) =>
        compact({
          network: entry.network,
          username: entry.username,
          url: entry.url,
        }),
      ),
    }),
    work: profile.work?.map((entry) =>
      compact({
        name: entry.name,
        position: entry.position,
        url: entry.url,
        startDate: entry.startDate,
        endDate: entry.endDate,
        summary: entry.summary,
        highlights: entry.highlights,
        x_matchwire: compact({
          provenance: entry.provenance,
          department: entry.department,
          team: entry.team,
          employmentType: entry.employmentType,
          workplaceType: entry.workplaceType,
          location: entry.location,
          sideJob: entry.sideJob,
          current: entry.current,
        }),
      }),
    ),
    volunteer: profile.volunteer?.map((entry) =>
      compact({
        organization: entry.organization,
        position: entry.position,
        url: entry.url,
        startDate: entry.startDate,
        endDate: entry.endDate,
        summary: entry.summary,
        highlights: entry.highlights,
        x_matchwire: { provenance: entry.provenance },
      }),
    ),
    education: profile.education?.map((entry) =>
      compact({
        institution: entry.institution,
        url: entry.url,
        area: entry.area,
        studyType: entry.studyType,
        startDate: entry.startDate,
        endDate: entry.endDate,
        score: entry.score,
        courses: entry.courses,
        x_matchwire: compact({
          provenance: entry.provenance,
          level: entry.level,
          current: entry.current,
        }),
      }),
    ),
    skills: profile.skills?.map((entry) =>
      compact({
        name: entry.name,
        keywords: entry.keywords,
        x_matchwire: compact({
          provenance: entry.provenance,
          proficiency: entry.proficiency,
        }),
      }),
    ),
    // Standard section dual-written with x_matchwire.languages: the ENGLISH
    // display name (the JSON Resume ecosystem convention — "English", not
    // "en") plus the derived fluency, nothing else — the coded entries
    // (incl. provenance) ride in the top-level x_matchwire copy, which is
    // what keeps export→import round trips identity.
    languages: profile.languages?.map((entry) =>
      compact({
        language: englishLanguageName(entry.language),
        fluency: deriveFluency(entry),
      }),
    ),
    certificates: profile.certificates?.map((entry) =>
      compact({
        name: entry.name,
        date: entry.date,
        issuer: entry.issuer,
        url: entry.url,
        x_matchwire: compact({
          provenance: entry.provenance,
          expiresAt: entry.expiresAt,
          credentialId: entry.credentialId,
        }),
      }),
    ),
    awards: profile.awards?.map((entry) =>
      compact({
        title: entry.title,
        date: entry.date,
        awarder: entry.awarder,
        summary: entry.summary,
        x_matchwire: { provenance: entry.provenance },
      }),
    ),
    publications: profile.publications?.map((entry) =>
      compact({
        name: entry.name,
        publisher: entry.publisher,
        releaseDate: entry.releaseDate,
        url: entry.url,
        summary: entry.summary,
        x_matchwire: { provenance: entry.provenance },
      }),
    ),
    projects: profile.projects?.map((entry) =>
      compact({
        name: entry.name,
        description: entry.description,
        highlights: entry.highlights,
        keywords: entry.keywords,
        startDate: entry.startDate,
        endDate: entry.endDate,
        url: entry.url,
        roles: entry.roles,
        entity: entry.entity,
        type: entry.type,
        x_matchwire: { provenance: entry.provenance },
      }),
    ),
    interests: profile.interests?.map((entry) =>
      compact({
        name: entry.name,
        keywords: entry.keywords,
        x_matchwire: { provenance: entry.provenance },
      }),
    ),
    x_matchwire: compact({
      schemaVersion: profile.schemaVersion,
      // Table-driven: the JP fields come from THE mapping table.
      ...pickJpExtensionFields(profile),
    }),
  });
}
