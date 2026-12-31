import { z } from "zod";
import { writtenBy } from "./text-author";
import {
  employmentTypeSchema,
  ISO_8601_DATE_PATTERN,
  languageCodeSchema,
  remoteWorkSchema,
  salaryRangeSchema,
  skillProficiencySchema,
  trimmedNonEmpty,
} from "./candidate";
import {
  addCertificateFoldDuplicateIssues,
  addSkillFoldDuplicateIssues,
  type CandidateSkillFacetEntry,
} from "./candidate-facets";
import {
  countryCodeSchema,
  type LocationPreference,
  locationPreferenceSchema,
  regionCodeSchema,
} from "./location";
import { materialMilestoneSchema } from "./material-disclosure";
import { desiredOfficeFrequencySchema } from "./office-frequency";
import {
  JOB_OCCUPATIONS_CEILING,
  occupationInputListSchema,
  occupationListSchema,
} from "./occupation";
import {
  addStringLimitIssues,
  EMAIL_MAX_LENGTH,
  STRING_MEDIUM_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
  type StringLimitRule,
  URL_MAX_LENGTH,
} from "./string-limits";
import { schemaVersionV3Schema } from "./version";

/**
 * Shared vocabularies: `employmentTypeSchema` / `remoteWorkSchema`
 * come from candidate.ts (this module already imports `./candidate`; the
 * reverse import would be circular) and re-exported here so job-side
 * consumers keep their import site. Same schema objects — the two sides can
 * never drift.
 */
export {
  type EmploymentType,
  employmentTypeSchema,
  type RemoteWork,
  remoteWorkSchema,
} from "./candidate";

/**
 * Canonical job posting contract (ADR-0065).
 *
 * schema.org/JobPosting-leaning by design (research 03 §1's allowed
 * asymmetry — the vocabulary is a good fit for postings), but canonical:
 * strict, versioned, and owned by matchwire. The schema.org JSON-LD that
 * Google for Jobs reads is a projection at the boundary
 * (`toSchemaOrgJobPosting`), never this contract.
 */

/** 24-hour clock time of day, zero-padded `"HH:MM"` (e.g. "09:00", "17:30"). */
const HH_MM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

const hhMm = (description: string) => z.string().regex(HH_MM_PATTERN).describe(description);

/** Contract period — indefinite (no fixed term) or fixed-term. */
export const contractPeriodSchema = z
  .strictObject({
    type: z.enum(["indefinite", "fixed_term"]).describe("Whether the contract has a fixed term."),
    endDate: z
      .string()
      .regex(ISO_8601_DATE_PATTERN)
      .optional()
      .describe("Fixed-term contract end date in ISO 8601. Month and day are optional."),
    renewalCriteria: trimmedNonEmpty(
      "Criteria for renewing a fixed-term contract. Use nonblank text.",
    ).optional(),
  })
  .describe("Labor-contract period: indefinite, or fixed-term with its renewal criteria.");

/** Trial period — whether one exists, and its length/conditions when it does. */
export const probationSchema = z
  .strictObject({
    exists: z.boolean().describe("Whether a probation period exists."),
    detail: trimmedNonEmpty(
      "Length and conditions of the probation period — free text, trimmed and non-empty.",
    ).optional(),
  })
  .describe("Probation period: existence plus its length/conditions.");

/** Working hours, breaks, and holidays. */
export const workingHoursSchema = z
  .strictObject({
    start: hhMm('Start of the working day as zero-padded 24-hour "HH:MM", e.g. "09:00".'),
    end: hhMm('End of the working day as zero-padded 24-hour "HH:MM", e.g. "18:00".'),
    breakMinutes: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Break time in minutes as a non-negative integer."),
    overtime: z.boolean().describe("Whether work beyond scheduled hours exists."),
    holidays: trimmedNonEmpty("Days off and holidays. Use nonblank text.").optional(),
  })
  .describe("Working hours: start/end, break, overtime, and days off.");

/** Applicable insurance — the four statutory schemes, mirroring the MHLW categories. */
export const socialInsuranceKindSchema = z
  .enum(["health_insurance", "employees_pension", "employment_insurance", "workers_compensation"])
  .describe("Statutory insurance scheme.");
export type SocialInsuranceKind = z.infer<typeof socialInsuranceKindSchema>;

/** Measures to prevent passive smoking — the measures taken at the place of work. */
export const smokingPolicySchema = z
  .strictObject({
    measures: z
      .enum(["no_smoking_indoors", "designated_smoking_area", "smoking_allowed", "other"])
      .describe("How the workplace limits exposure to secondhand smoke."),
    note: trimmedNonEmpty(
      "Details of the passive-smoking prevention measures — free text, trimmed and non-empty.",
    ).optional(),
  })
  .describe("Passive-smoking prevention measures at the place of work.");

/**
 * Statutory working-condition disclosure items — Employment Security Act Article 5-3 and Ordinance for
 * Enforcement Article 4-2, including the April 2024 amendments. The GROUP is optional
 * (drafts save half-finished; additive-only within a major) — statutory requiredness binds at publish time via
 * `jobPostingPublishReadiness`, never in this schema.
 */
export const laborConditionsSchema = z
  .strictObject({
    placeOfWork: trimmedNonEmpty(
      "Workplace at hiring. Describe it here and put location codes in jobLocations.",
    ).optional(),
    placeOfWorkChangeScope: trimmedNonEmpty(
      "How the workplace may change after hiring. Use nonblank text.",
    ).optional(),
    workScopeChange: trimmedNonEmpty(
      "How the duties may change after hiring. Use nonblank text.",
    ).optional(),
    contractPeriod: contractPeriodSchema.optional(),
    probation: probationSchema.optional(),
    workingHours: workingHoursSchema.optional(),
    socialInsurance: z
      .array(socialInsuranceKindSchema)
      .optional()
      .describe("Applicable insurance schemes. [] means none apply. Omit if undisclosed."),
    smokingPolicy: smokingPolicySchema.optional(),
  })
  .describe(
    "Working conditions for disclosure in Japan. Drafts may omit these fields. Meet the required disclosures before publishing.",
  );

/**
 * Applicant location — where applicants may apply from. A discriminated union makes invalid states
 * unrepresentable: "no restriction" is spelled `{ type: "anywhere" }`, never an empty country list. Extensible
 * later with e.g. a `regions` arm without reshaping.
 */
export const applicantLocationSchema = z
  .discriminatedUnion("type", [
    z.strictObject({
      type: z
        .literal("anywhere")
        .describe("No location restriction — applications are accepted from anywhere."),
    }),
    z.strictObject({
      type: z
        .literal("countries")
        .describe("Applications are accepted only from the listed countries."),
      countries: z
        .array(countryCodeSchema)
        .nonempty()
        .refine((codes) => new Set(codes).size === codes.length, {
          message: "Country codes must be unique",
        })
        .describe(
          'List one or more unique ISO 3166-1 alpha-2 codes in order. For no restriction use type "anywhere" instead.',
        ),
    }),
  ])
  .describe("Where applicants may apply from. Omit if undisclosed.");

/**
 * Visa sponsorship for overseas applicants. Same house shape as {@link probationSchema}
 * (boolean + optional free-text detail): a two-layer "badge + prose" structure at the posting level. Absent =
 * undisclosed; `available: false` is a disclosed, displayed state (JapanDev "No visa sponsorship from
 * overseas").
 */
export const visaSponsorshipSchema = z
  .strictObject({
    available: z
      .boolean()
      .describe(
        "Whether visa sponsorship is offered. false is a disclosed no — distinct from the group being absent (undisclosed).",
      ),
    detail: trimmedNonEmpty(
      "Conditions, eligible visa statuses, and similar sponsorship detail — free text, trimmed and non-empty.",
    ).optional(),
  })
  .describe("Visa sponsorship: availability plus optional conditions. Absent = undisclosed.");
export type VisaSponsorship = z.infer<typeof visaSponsorshipSchema>;

/**
 * Relocation support — relocation support for applicants moving for the role. Independent of {@link
 * visaSponsorshipSchema} (a Japan-domestic employer can offer relocation without visa sponsorship — the audited
 * sites badge them separately). Absent = undisclosed; `available: false` is a disclosed no (JapanDev/TokyoDev
 * "No relocation support").
 */
export const relocationSupportSchema = z
  .strictObject({
    available: z
      .boolean()
      .describe(
        "Whether relocation support is offered. false is a disclosed no — distinct from the group being absent (undisclosed).",
      ),
    detail: trimmedNonEmpty(
      "What the relocation support covers (temporary housing, flights, moving costs, etc.) — free text, trimmed and non-empty.",
    ).optional(),
  })
  .describe(
    "Relocation support: availability plus optional detail of what is covered. Absent = undisclosed.",
  );
export type RelocationSupport = z.infer<typeof relocationSupportSchema>;

/**
 * Side-job acceptance — whether this engagement can run alongside the person's
 * primary job. Orthogonal to `employmentType`, the same ruling as the
 * candidate work entry's `sideJob` flag: contractor work as a main job and a
 * side engagement are different axes, so employment form is never a proxy for
 * side-job-ness. A declaration, not a requirement gate — it never blocks
 * publishing. Absent = undisclosed; `available: false` is a disclosed no.
 */
export const sideJobAcceptanceSchema = z
  .strictObject({
    available: z
      .boolean()
      .describe(
        "Whether the engagement can be worked alongside a primary job. false is a disclosed no — distinct from the group being absent (undisclosed).",
      ),
    detail: trimmedNonEmpty(
      "Conditions on side workers (weekly hours, meeting windows, conflict-of-interest rules, etc.) — free text, trimmed and non-empty.",
    ).optional(),
  })
  .describe(
    "Side-job acceptance: whether the engagement can run alongside a primary job, plus optional conditions. Absent = undisclosed.",
  );

/**
 * Whether the posting declares it can be worked alongside a primary job —
 * the ONE point predicate of the side-job lens (the SQL twin is the frame
 * list's side-job facet arm). Absent and a disclosed no are both false.
 */
export function jobAcceptsSideWork(posting: Pick<JobPosting, "sideJobAcceptance">): boolean {
  return posting.sideJobAcceptance?.available === true;
}

/**
 * Language level — the ordered proficiency ladder for job-side language requirements, least to most proficient:
 * `none < basic < conversational < business < fluent`. TokyoDev's 5-level filter vocabulary verbatim
 * (JapanDev's 4-level vocabulary maps injectively into it); the order is load-bearing — "at least
 * conversational" min-threshold filters index into this array. `"none"` is a disclosed not-required, distinct
 * from the whole field being absent (undisclosed).
 */
export const LANGUAGE_LEVELS = ["none", "basic", "conversational", "business", "fluent"] as const;
export type LanguageLevel = (typeof LANGUAGE_LEVELS)[number];

/**
 * Language requirements — one per-language minimum proficiency requirement. A two-layer structure combines a
 * closed language × level enum (the filter/matching axis) with an optional free-text supplement — "equivalent to
 * JLPT N1" nuance rides `detail`, never the enum.
 */
export const languageRequirementSchema = z
  .strictObject({
    language: languageCodeSchema,
    level: z
      .enum(LANGUAGE_LEVELS)
      .describe('Minimum proficiency. Use "none" if no proficiency is required.'),
    detail: trimmedNonEmpty(
      'Supplementary free text on the language requirement, e.g. "equivalent to JLPT N1" — trimmed and non-empty.',
    ).optional(),
  })
  .describe("Minimum proficiency for one language, with optional details.");
export type LanguageRequirement = z.infer<typeof languageRequirementSchema>;

/**
 * Experience requirements — minimum years of professional experience required to apply. It uses the shared
 * value + optional free-text detail shape: `minYears` is the filter/matching axis, while nuance (for example,
 * "professional web-application development experience") rides `detail`. Years — not months — is standard in
 * Japanese job postings; the schema.org projection multiplies by 12 exactly. Absent = undisclosed;
 * `minYears: 0` explicitly permits applicants without experience.
 */
export const experienceRequirementSchema = z
  .strictObject({
    minYears: z
      .number()
      .int()
      .min(0)
      .max(50)
      .describe("Minimum years of experience. Set 0 if no experience is required."),
    detail: trimmedNonEmpty("Experience sought. Use nonblank text.").optional(),
  })
  .describe("Required experience. Omit if undisclosed.");
export type ExperienceRequirement = z.infer<typeof experienceRequirementSchema>;

/**
 * Education level — the ordered education ladder for job-side education requirements, least to most advanced:
 * `none < high_school < associate < bachelor < master < doctorate`. The order is load-bearing — it ranks the
 * levels, and a test pins the candidate-side ladder as its suffix (ADR-0176).
 * `"none"` explicitly means no education requirement, distinct from the whole field being absent (undisclosed).
 * Google's `professional certificate` credential token is deliberately NOT a rung: it is not an ordered
 * academic level — the certifications axis ({@link certificationRequirementSchema}) owns credential
 * requirements.
 */
export const EDUCATION_LEVELS = [
  "none",
  "high_school",
  "associate",
  "bachelor",
  "master",
  "doctorate",
] as const;
export type EducationLevel = (typeof EDUCATION_LEVELS)[number];

/**
 * Education requirement — the minimum education level required to apply. The shared shape combines a closed
 * ordered enum with an optional free-text supplement — nuances such as "computer
 * science major" or "equivalent professional experience accepted" ride `detail`, never the enum.
 */
export const educationRequirementSchema = z
  .strictObject({
    minLevel: z
      .enum(EDUCATION_LEVELS)
      .describe(
        'Minimum education. Use "none" for no requirement and "associate" for junior, technical or vocational college.',
      ),
    detail: trimmedNonEmpty(
      "Field of study or accepted equivalents. Use nonblank text.",
    ).optional(),
  })
  .describe("Minimum education level and optional details. Omitted if undisclosed.");
export type EducationRequirement = z.infer<typeof educationRequirementSchema>;

/**
 * Required certification — one required certification/license. Vocabulary aligned with the candidate-side
 * `certificateSchema` (name / issuer / URL) so requirement↔claim matching reads symmetric
 * structures, minus the claim-side date/provenance fields (a requirement is not a claim).
 */
export const certificationRequirementSchema = z
  .strictObject({
    name: trimmedNonEmpty(
      'Certification name, e.g. "AWS Certified Solutions Architect" or "PMP" — trimmed and non-empty.',
    ),
    issuer: trimmedNonEmpty('Issuing organization, e.g. "IPA" — trimmed and non-empty.').optional(),
    url: z.url().optional().describe("URL of the certification or issuing organization."),
    detail: trimmedNonEmpty(
      "Additional terms for this certification. Use nonblank text.",
    ).optional(),
  })
  .describe("Required certification name and optional issuer, URL and details.");
export type CertificationRequirement = z.infer<typeof certificationRequirementSchema>;

/**
 * Necessity — the required/preferred classification for job-side skill requirements, stronger first:
 * `required` then `preferred`. Locked order; growth is additive-only (append, never reorder).
 */
export const SKILL_NECESSITIES = ["required", "preferred"] as const;
export type SkillNecessity = (typeof SKILL_NECESSITIES)[number];

/**
 * Skill requirements — one structured skill demand. The shape is directly comparable with the candidate-side
 * `skillSchema`: `name` follows the same raw-verbatim policy (research 03-skill-ontology §2) and
 * `minProficiency` reuses the SAME `skillProficiencySchema` (mw7 ladder), so demand and supply levels are
 * numerically comparable (candidate `level >=` `minProficiency.level`, folded by consumers — not here).
 * `minProficiency` — not `proficiency` — because the job side states a floor while the candidate side states a
 * fact; the asymmetric name encodes the comparison direction while the value shape stays identical. No
 * `provenance` / `keywords`: those are candidate-claim concepts, while postings are employer-authored
 * requirements.
 */
export const skillRequirementSchema = z
  .strictObject({
    name: trimmedNonEmpty(
      "One verbatim skill. Trim spaces only. Never split on commas or slashes.",
    ),
    necessity: z
      .enum(SKILL_NECESSITIES)
      .describe("Choose required or preferred. Put unclassified skills in skills instead."),
    minProficiency: skillProficiencySchema
      .optional()
      .describe(
        "Minimum demanded proficiency on the SAME mw7 scale candidate skills use. Absent = no level floor stated.",
      ),
    detail: trimmedNonEmpty("Additional details about this skill. Use nonblank text.").optional(),
  })
  .describe("One required or preferred skill, with an optional minimum proficiency and details.");
export type SkillRequirement = z.infer<typeof skillRequirementSchema>;

/**
 * Material kinds a posting can declare for submission — a CLOSED vocabulary
 * because downstream machines read it (request generation at stage reach).
 * Openness rides `other` + a mandatory `detail` naming the document (the
 * {@link smokingPolicySchema} house pattern). This is a DIFFERENT axis from
 * the candidate shelf's import-source kinds (a format axis) and from free
 * file-name labels — no existing vocabulary covers "which document is asked
 * for". Locked order; growth is additive-only (append, never reorder).
 */
export const JOB_MATERIAL_KINDS = ["work_history", "resume", "portfolio", "other"] as const;
export type JobMaterialKind = (typeof JOB_MATERIAL_KINDS)[number];

/**
 * Derive the three request stages from {@link materialMilestoneSchema} so they
 * stay in sync. Every request needs a milestone. `MaterialMilestoneReach`
 * also allows `none`, which means the candidate has reached no milestone.
 */
export const jobMaterialStageSchema = z
  .enum([...materialMilestoneSchema.options])
  .describe("Stage when the company requests this document.");
export type JobMaterialStage = z.infer<typeof jobMaterialStageSchema>;

/**
 * Submission necessity — required or optional. NOT {@link SKILL_NECESSITIES}:
 * "optional" means "need not be submitted at all", not "preferred if
 * submitted" — necessity and preference are different vocabularies. Locked
 * order; growth is additive-only (append, never reorder).
 */
export const MATERIAL_NECESSITIES = ["required", "optional"] as const;
export type MaterialNecessity = (typeof MATERIAL_NECESSITIES)[number];

/**
 * One declared submission material: kind × requested stage × necessity, plus
 * an optional free-text `detail` narrowing the ask — mandatory for
 * kind `other`, where it IS the declaration's name.
 */
export const materialRequirementSchema = z
  .strictObject({
    kind: z.enum(JOB_MATERIAL_KINDS).describe("Kind of document requested."),
    detail: trimmedNonEmpty(
      'Name or specify the document in nonblank text. Required for kind "other".',
    ).optional(),
    stage: jobMaterialStageSchema,
    necessity: z
      .enum(MATERIAL_NECESSITIES)
      .describe('Submission necessity: "required" or "optional". Other values are rejected.'),
  })
  .refine((requirement) => requirement.kind !== "other" || requirement.detail !== undefined, {
    message: 'detail is required when kind is "other"',
    path: ["detail"],
    // Machine-readable discriminator: this custom issue lands on a path the
    // write-boundary ceiling table also rules, and error-copy layers must
    // not read it as a length violation.
    params: { requiredDetail: true },
  })
  .describe("One document, when to submit it and whether submission is required.");
export type MaterialRequirement = z.infer<typeof materialRequirementSchema>;

/**
 * Engineering ceiling for the contact phone string — a named deviation below
 * the SHORT tier: a phone number in customary domestic notation never needs
 * 256 characters, and the class-only pattern already bounds the alphabet.
 * Enforced only in {@link jobPostingWriteSchema}.
 */
export const JOB_CONTACT_PHONE_MAX_LENGTH = 32;

/**
 * Customary domestic phone notation, character class only — digits, `+`,
 * `-`, spaces and parentheses, opening and closing on a non-space, with at
 * least one digit. No E.164 normalization and no verification: the value is
 * a published string the reader dials, never a delivery target of ours.
 */
const JOB_CONTACT_PHONE_PATTERN = /^(?=.*[0-9])[0-9+(](?:[0-9+\-() ]*[0-9)])?$/;

/**
 * The employer's published point of contact for the posting (ADR-0216):
 * posting content that publishes as-is with no disclosure mechanism — the
 * employer is the publishing party and the posting is a public document. At
 * least one channel (phone or email) must be present; a note alone names
 * nobody reachable.
 */
export const jobContactSchema = z
  .strictObject({
    // unbounded-string: read contract — the write boundary (JOB_POSTING_STRING_LIMITS contact.phone) owns the ceiling (ADR-0153).
    phone: writtenBy("company", z.string().regex(JOB_CONTACT_PHONE_PATTERN))
      .optional()
      .describe(
        'Phone number in customary domestic notation, e.g. "03-1234-5678" or "+81 3 1234 5678" — digits, "+", "-", spaces and parentheses only; never normalized or verified.',
      ),
    // unbounded-string: read contract — the write boundary (JOB_POSTING_STRING_LIMITS contact.email) owns the ceiling (ADR-0153).
    email: writtenBy("company", z.email())
      .optional()
      .describe("Contact email address for enquiries about this posting."),
    note: writtenBy(
      "company",
      trimmedNonEmpty(
        "One line beside the channels — the department, the person in charge, reception hours — trimmed and non-empty.",
      ),
    ).optional(),
  })
  .refine((contact) => contact.phone !== undefined || contact.email !== undefined, {
    message: "contact requires a phone or an email",
    path: ["phone"],
    // Machine-readable discriminator: this custom issue lands on a path the
    // write-boundary ceiling table also rules, and error-copy layers must
    // read it as a missing required channel, never as a length violation.
    params: { requiredChannel: true },
  })
  .describe(
    "Employer contact for the posting: phone and/or email (at least one), plus an optional one-line note. Published as posting content — no disclosure gate.",
  );
export type JobContact = z.infer<typeof jobContactSchema>;

/**
 * One locale-neutral line of a contact for plain-text carriers (a mail body,
 * a calendar file's description): the channels joined by " / ", the note
 * appended in parentheses. The web faces keep their own linked rendering;
 * this is the text every locale's carrier line embeds verbatim.
 */
export function formatJobContactText(contact: JobContact): string {
  const channels = [contact.phone, contact.email].filter(
    (channel): channel is string => channel !== undefined,
  );
  const line = channels.join(" / ");
  return contact.note === undefined ? line : `${line} (${contact.note})`;
}

export const hiringOrganizationSchema = z
  .strictObject({
    name: z.string().min(1).describe("Hiring organization display name."),
    sameAs: z.url().optional().describe("Canonical URL identifying the organization."),
    address: trimmedNonEmpty(
      "Recruiting organization address on one line. Publish as entered after trimming spaces. Required for external publication only. No address verification. It does not affect matching or search.",
    ).optional(),
  })
  .describe(
    "The organization hiring for this posting: its display name, an optional canonical URL, and the optional one-line address the external publication discloses.",
  );

/**
 * The canonical job posting the company AI negotiates over.
 *
 * The occupation classification is the ADDITIVE `occupations` axis because
 * a structured consumer exists in the count predicates (ADR-0102). The
 * raw-verbatim discipline still holds:
 * `title` stays the raw occupation verbatim and is never destroyed or
 * rewritten (research 03 §9), occupation-axis RANKING stays content-RRF
 * over that raw title (ADR-0072/0104 — `occupations` codes are
 * predicate-only), and the taxonomy is ADR-0102's (canonical = ESCO
 * occupation URIs; O*NET-SOC as a projection bridge; JSOC as JP-domestic
 * auxiliary).
 */
const jobPostingObject = z
  .strictObject({
    schemaVersion: schemaVersionV3Schema,
    title: z.string().min(1).describe("Posting title (non-empty)."),
    description: z.string().min(1).describe("Full free-text description of the role (non-empty)."),
    occupations: occupationListSchema(JOB_OCCUPATIONS_CEILING)
      .nonempty()
      .optional()
      .describe(
        "Occupations in order, each with a unique ID and optional name. Omit if unclassified. An empty list is invalid. The job title stays separate.",
      ),
    employmentType: employmentTypeSchema.optional(),
    hiringOrganization: hiringOrganizationSchema,
    contact: jobContactSchema
      .optional()
      .describe(
        "Employer contact for enquiries, including phone or email and an optional note. Published as written if supplied. It does not affect publication, matching or search.",
      ),
    jobLocation: regionCodeSchema
      .optional()
      .describe(
        "ISO 3166-2 location code such as JP-13. Use jobLocations for the full list. This value appears only for a single region.",
      ),
    jobLocations: z
      .array(locationPreferenceSchema)
      .nonempty()
      .refine((entries) => new Set(entries).size === entries.length, {
        message: "Location entries must be unique",
      })
      .optional()
      .describe(
        'Work locations as unique country or region codes in the order supplied, e.g. ["JP-13", "JP-27"] for either site or ["JP"] for anywhere in Japan. Including a country and one of its regions is allowed. An empty list is rejected. If absent, check jobLocation. If both are absent, the location is undisclosed.',
      ),
    remote: remoteWorkSchema.optional(),
    officeFrequency: desiredOfficeFrequencySchema
      .optional()
      .describe(
        "Actual attendance, from min (least office time) to max (most), both inclusive. Omit if undisclosed. Set remote to full if max is remote_only or office_monthly, none if min is office_daily_remote_ok or office_daily, otherwise hybrid.",
      ),
    applicantLocation: applicantLocationSchema.optional(),
    visaSponsorship: visaSponsorshipSchema.optional(),
    relocationSupport: relocationSupportSchema.optional(),
    sideJobAcceptance: sideJobAcceptanceSchema.optional(),
    languageRequirements: z
      .array(languageRequirementSchema)
      .nonempty()
      .refine(
        (requirements) =>
          new Set(requirements.map((requirement) => requirement.language)).size ===
          requirements.length,
        { message: "Language codes must be unique" },
      )
      .optional()
      .describe(
        'List one or more unique ISO 639-1 language codes in order. Omit if undisclosed. Level "none" means no requirement.',
      ),
    experienceRequirement: experienceRequirementSchema.optional(),
    educationRequirement: educationRequirementSchema.optional(),
    certificationRequirements: z
      .array(certificationRequirementSchema)
      .nonempty()
      .refine(
        (requirements) =>
          new Set(requirements.map((requirement) => requirement.name)).size === requirements.length,
        { message: "Certification names must be unique" },
      )
      .optional()
      .describe(
        "List required certifications in order with unique names. Omit if undisclosed. An empty list is invalid.",
      ),
    baseSalary: salaryRangeSchema.optional(),
    skills: z
      .array(z.string().describe("A required or desired skill."))
      .optional()
      .describe("Skills required or desired for the role."),
    skillRequirements: z
      .array(skillRequirementSchema)
      .nonempty()
      .refine(
        (requirements) =>
          new Set(requirements.map((requirement) => requirement.name)).size === requirements.length,
        { message: "Skill names must be unique" },
      )
      .optional()
      .describe(
        "List one or more skills in order with unique verbatim names. Omit if undisclosed. A name may also appear in skills.",
      ),
    materialRequirements: z
      .array(materialRequirementSchema)
      .nonempty()
      .refine(
        (requirements) =>
          new Set(
            requirements.map((requirement) =>
              JSON.stringify([requirement.kind, requirement.detail ?? null]),
            ),
          ).size === requirements.length,
        { message: "Material (kind, detail) pairs must be unique" },
      )
      .optional()
      .describe(
        "List at least one document in order. Each (kind, detail) pair can appear only once, with one stage and one necessity. Omit if undisclosed.",
      ),
    laborConditions: laborConditionsSchema.optional(),
  })
  .describe("Job posting. Use schemaVersion and omit unknown fields, including in nested objects.");

/** The posting, declared as the company's text: every field below is what its staff wrote. */
export const jobPostingSchema = writtenBy("company", jobPostingObject);

export type JobPosting = z.infer<typeof jobPostingSchema>;

/**
 * THE read-through from the deprecated single `jobLocation` to the plural
 * `jobLocations` (1.12.0): the list when present, else the single value as a
 * one-entry list, else `[]` (undisclosed). Every TS reader of the work
 * location goes through this helper — a raw `posting.jobLocation` read would
 * silently miss multi-site and whole-country postings. The SQL twin is the
 * `COALESCE` read-through inside `jobWithinDesiredLocations`
 * (`@matchwire/db` job-frame).
 */
export function jobLocationsOf(
  posting: Pick<JobPosting, "jobLocation" | "jobLocations">,
): readonly LocationPreference[] {
  return posting.jobLocations ?? (posting.jobLocation !== undefined ? [posting.jobLocation] : []);
}

/**
 * Write-choke canonicalization of the work-location pair (pure; applied by
 * `createJobPosting` / `saveJobPosting` after the write-schema parse):
 *
 * - `jobLocations` present → it is the truth; `jobLocation` is RE-DERIVED as
 *   a mirror: the single value when the list is exactly one REGION entry,
 *   absent otherwise. A multi-site or whole-country list must never leave a
 *   stale single value behind — a legacy reader would take "the location is
 *   JP-13" for a posting that also hires in JP-27; absent ("unknown") is safe
 *   where a wrong value is not.
 * - only `jobLocation` present (a legacy writer) → folded into a one-entry
 *   `jobLocations`; the single value is preserved.
 * - both absent → untouched (undisclosed).
 */
export function canonicalizeJobLocations(posting: JobPosting): JobPosting {
  if (posting.jobLocations !== undefined) {
    const [head] = posting.jobLocations;
    const isSingleRegionEntry =
      posting.jobLocations.length === 1 && head !== undefined && head.includes("-");
    const mirror = isSingleRegionEntry ? head : undefined;
    const { jobLocation: _dropped, ...rest } = posting;
    return mirror !== undefined ? { ...rest, jobLocation: mirror } : rest;
  }
  if (posting.jobLocation !== undefined) {
    return { ...posting, jobLocations: [posting.jobLocation] };
  }
  return posting;
}

/**
 * Engineering ceiling for the posting `description` — a deliberate deviation
 * above the LONG tier: the description is the posting's whole document body,
 * the same rank as the company profile `intro` (which pins the same 20_000).
 * Enforced only in {@link jobPostingWriteSchema}; never surfaced as a
 * "limit" in copy outside the length error message.
 */
export const JOB_DESCRIPTION_MAX_LENGTH = 20_000;

/**
 * Path → ceiling table driving {@link jobPostingWriteSchema} (ADR-0153).
 * The single source for both the write refinement and the length-error copy
 * (via `stringLimitForPath`). Pattern-bounded fields (dates, HH:MM, region
 * codes, enums) carry no rule — their regex already bounds them.
 */
export const JOB_POSTING_STRING_LIMITS: ReadonlyArray<StringLimitRule> = [
  { path: ["title"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["description"], max: JOB_DESCRIPTION_MAX_LENGTH },
  { path: ["occupations", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["hiringOrganization", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["hiringOrganization", "sameAs"], max: URL_MAX_LENGTH },
  { path: ["hiringOrganization", "address"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["contact", "phone"], max: JOB_CONTACT_PHONE_MAX_LENGTH },
  { path: ["contact", "email"], max: EMAIL_MAX_LENGTH },
  { path: ["contact", "note"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["visaSponsorship", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["relocationSupport", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["sideJobAcceptance", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["languageRequirements", "*", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["experienceRequirement", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["educationRequirement", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["certificationRequirements", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["certificationRequirements", "*", "issuer"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["certificationRequirements", "*", "url"], max: URL_MAX_LENGTH },
  { path: ["certificationRequirements", "*", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["skills", "*"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["skillRequirements", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["skillRequirements", "*", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["materialRequirements", "*", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["laborConditions", "placeOfWork"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["laborConditions", "placeOfWorkChangeScope"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["laborConditions", "workScopeChange"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["laborConditions", "contractPeriod", "renewalCriteria"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["laborConditions", "probation", "detail"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["laborConditions", "workingHours", "holidays"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["laborConditions", "smokingPolicy", "note"], max: STRING_MEDIUM_MAX_LENGTH },
];

/**
 * Write-boundary variant of the canonical contract: adds ceilings that the
 * read contract cannot carry (additive-only freeze — stored postings predate
 * them and must always read back), plus fold uniqueness over
 * `skillRequirements` names and `certificationRequirements` names
 * (the certificate twin) — the read contract's frozen verbatim
 * refines stay as-is, and the fold checks subsume them here. Write chokes
 * validate NEW postings with this schema; read paths keep parsing with
 * {@link jobPostingSchema} (the `candidateProfileWriteSchema` pattern).
 */
/** The write-boundary refinements, shared by {@link jobPostingWriteSchema} and its MCP input twin. */
function refineJobPostingWrite(
  posting: Pick<JobPosting, "skillRequirements" | "certificationRequirements">,
  context: z.RefinementCtx,
): void {
  addStringLimitIssues(context, posting, JOB_POSTING_STRING_LIMITS);
  addSkillFoldDuplicateIssues(
    context,
    "skillRequirements",
    (posting.skillRequirements ?? []).map((requirement) => requirement.name),
  );
  addCertificateFoldDuplicateIssues(
    context,
    "certificationRequirements",
    (posting.certificationRequirements ?? []).map((requirement) => requirement.name),
  );
}

// The occupation element is the canonical one (`name` optional): a writer may
// hand a display name over, and the save choke stores the number alone.
export const jobPostingWriteSchema = jobPostingSchema.superRefine(refineJobPostingWrite);

/**
 * The MCP `create_job_posting` / `update_job_posting` input twin: {@link jobPostingWriteSchema}
 * with `occupations` taking the input element — `{ id, name? }` or a bare `{ name }` the handler resolves
 * into a row before the save choke (which keeps the write schema). Same ceiling, same refinements.
 */
export const jobPostingInputSchema = jobPostingSchema
  .extend({
    occupations: occupationInputListSchema(JOB_OCCUPATIONS_CEILING)
      .nonempty()
      .optional()
      .describe(
        "Occupations in order. Send unique IDs from the occupation search or { name } for a new occupation. A supplied name beside an ID is ignored. Omit if unclassified. An empty list is invalid. Keep the job title separate.",
      ),
  })
  .superRefine(refineJobPostingWrite);

export type JobPostingInput = z.infer<typeof jobPostingInputSchema>;

/**
 * Matching predicate skill column: the names whose `necessity === "required"`, in `skillRequirements` order.
 * This is the ONLY skill list matching predicates may consume — the flat `skills` list is a required/desired
 * MIX (see its describe), so falling back to it would over-constrain the candidate pool. Deliberately NO flat
 * fallback: `skillRequirements` absent = no skill constraint stated = `[]`. Display surfaces keep reading
 * this name-only projection; predicates that honor proficiency floors read {@link requiredSkillDemands}.
 * Display and matching read REQUIRED only; the search band's skills condition reads every listed name
 * through {@link listedSkillNames} — two readings, two names, never one function serving both.
 */
export function requiredSkillNames(posting: Pick<JobPosting, "skillRequirements">): string[] {
  return (posting.skillRequirements ?? [])
    .filter((requirement) => requirement.necessity === "required")
    .map((requirement) => requirement.name);
}

/**
 * Every skill name the posting LISTS, for the search band's skills condition (ADR-0242): the flat `skills`
 * entries first, then every `skillRequirements` name whatever its necessity — "uses Go" includes the postings
 * that merely welcome Go. Order-preserving, duplicates kept (a name may sit in both lists); the predicate
 * reads the result as a set after normalization. Both lists absent = `[]` — the posting lists nothing, and
 * the skills facet EXCLUDES it. The SQL twin over the stored document is `mw_normalized_job_skill_names`
 * (`@matchwire/db` migration 0240), which additionally folds each name; keep the two unions identical.
 */
export function listedSkillNames(
  posting: Pick<JobPosting, "skills" | "skillRequirements">,
): string[] {
  return [
    ...(posting.skills ?? []),
    ...(posting.skillRequirements ?? []).map((requirement) => requirement.name),
  ];
}

/**
 * The floor-carrying sibling of {@link requiredSkillNames}: required entries in `skillRequirements` order,
 * projected straight onto the skills-facet entry form — a bare name when no `minProficiency` is stated, else
 * `{ name, minLevel: minProficiency.level }` (mw7 is the only scale, so the raw level is the whole floor).
 * Same non-negotiables as the name projection: `preferred` never participates, and there is NO flat fallback.
 */
export function requiredSkillDemands(
  posting: Pick<JobPosting, "skillRequirements">,
): CandidateSkillFacetEntry[] {
  return (posting.skillRequirements ?? [])
    .filter((requirement) => requirement.necessity === "required")
    .map((requirement) =>
      requirement.minProficiency === undefined
        ? requirement.name
        : { name: requirement.name, minLevel: requirement.minProficiency.level },
    );
}

export type LaborConditions = z.infer<typeof laborConditionsSchema>;
export type ContractPeriod = z.infer<typeof contractPeriodSchema>;
export type SmokingPolicy = z.infer<typeof smokingPolicySchema>;
