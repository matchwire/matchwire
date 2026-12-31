import { z } from "zod";
import { writtenBy } from "./text-author";
import { addCertificateFoldDuplicateIssues, addSkillFoldDuplicateIssues } from "./candidate-facets";
import { MOBILITY_LEVELS, provenanceSchema } from "./capture";
import { employmentTypeSchema } from "./employment-type";
import { countryCodeSchema, locationPreferenceSchema, regionCodeSchema } from "./location";
import { DESIRED_OCCUPATIONS_CEILING, occupationListSchema } from "./occupation";
import { desiredOfficeFrequencySchema } from "./office-frequency";
import { desiredSalariesSchema } from "./salary-rows";
import { CANDIDATE_EDUCATION_LEVELS } from "./education-catalog";
import { LANGUAGE_CODES, LANGUAGE_FLUENCY_LEVELS } from "./language-catalog";
import {
  addStringLimitIssues,
  STRING_MEDIUM_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
  type StringLimitRule,
  URL_MAX_LENGTH,
} from "./string-limits";
import { schemaVersionV4Schema } from "./version";

/**
 * Canonical candidate profile contract (ADR-0065).
 *
 * This — not JSON Resume — is what matchwire stores and what matching reads.
 * Strict at every nesting level: unknown keys are rejected anywhere in the
 * document. JSON Resume is a boundary format behind
 * `fromJsonResume`/`toJsonResume` (see `boundary/json-resume.ts`).
 */

/** Trimmed, non-empty string (no leading/trailing whitespace). */
export const TRIMMED_NON_EMPTY_PATTERN = /^\S(?:[\s\S]*\S)?$/;

export const trimmedNonEmpty = (description: string) =>
  z.string().regex(TRIMMED_NON_EMPTY_PATTERN).describe(description);

/**
 * Engineering ceiling for the self-introduction (`basics.summary`) — the single
 * source for the write-boundary validation, the rewrite prompt's length
 * instruction, the CV-import extraction clamp, the editor's remaining-count
 * display, and generated summary drafts. Enforced only in
 * {@link candidateProfileWriteSchema}: the canonical read contract cannot
 * tighten within a major, so stored longer documents must always read back.
 * Never surfaced as a "limit" in copy outside the length error message.
 */
export const BASICS_SUMMARY_MAX_LENGTH = 2_000;

/**
 * ISO 8601 date with optional month/day — the same pattern the JSON Resume
 * schema uses, so exports always validate against the boundary schema.
 */
export const ISO_8601_DATE_PATTERN = /^[1-2]\d{3}(-[0-1]\d(-[0-3]\d)?)?$/;

const isoDate = (description: string) =>
  writtenBy("matchwire", z.string().regex(ISO_8601_DATE_PATTERN)).describe(description);

/**
 * The closed language vocabulary (ADR-0174): ISO 639-1 codes plus the
 * explicit allowlist (`yue`, `nan`), enforced by MEMBERSHIP — an unassigned
 * two-letter string (`xx`), a region-qualified tag (`zh-TW`), a three-letter
 * code outside the allowlist (`jpn`), and a language name are all rejected.
 * Shared by candidate language claims and job-side language requirements, so
 * both sides move together.
 */
export const languageCodeSchema = z
  .enum(LANGUAGE_CODES)
  .describe(
    'Language code from the closed vocabulary: ISO 639-1 two-letter codes plus the allowlist "yue" (Cantonese) and "nan" (Taiwanese Hokkien), e.g. "ja", "en", "zh". Language names, unassigned codes, region-qualified tags ("zh-TW"), and uppercase are rejected.',
  );

/**
 * schema.org employment types — the shared vocabulary also used by
 * `JobPosting.employmentType` and the employment-types facet. Defined in the
 * LEAF `./employment-type` module (this file and `candidate-facets.ts` both
 * need the value from opposite sides of the catalog import cycle) and
 * re-exported here so every existing import path keeps working. job.ts keeps
 * importing from `./candidate` (the reverse import would be circular).
 */
export { employmentTypeSchema, type EmploymentType } from "./employment-type";

/**
 * Remote classification — matchwire canonical remote-work classification.
 *
 * Shared vocabulary also used by `JobPosting.remote`. Defined here for the same import-direction reason as
 * {@link employmentTypeSchema}.
 */
export const remoteWorkSchema = z
  .enum(["none", "hybrid", "full"])
  .describe(
    'Remote-work classification: "none" (on-site), "hybrid", or "full" (fully remote). Other values are rejected; absent = undisclosed. "Full remote within Japan" composes as remote "full" + applicantLocation countries ["JP"].',
  );
export type RemoteWork = z.infer<typeof remoteWorkSchema>;

/**
 * Provenance of a claim-bearing entry. Optional on input; defaults to
 * "provided" (self-reported) when absent.
 */
const claimProvenance = provenanceSchema
  .default("provided")
  .describe(
    "Source: provided (self-report, default), observed or inferred. Verification is separate.",
  );

const salaryCurrency = writtenBy("matchwire", z.string().regex(/^[A-Z]{3}$/))
  .default("JPY")
  .describe('ISO 4217 currency code (exactly three uppercase letters). Defaults to "JPY".');

const salaryUnitSchema = z
  .enum(["YEAR", "MONTH", "HOUR"])
  .default("YEAR")
  .describe('Salary period unit: "YEAR" (annual amounts, the default), "MONTH", or "HOUR".');

const minLteMax = (value: { min?: number; max?: number }) =>
  value.min === undefined || value.max === undefined || value.min <= value.max;

/** Salary range of `JobPosting.baseSalary` (the shape `desiredSalaries` rows mirror per currency). */
export const salaryRangeSchema = z
  .strictObject({
    currency: salaryCurrency,
    min: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Lower bound of the range as a non-negative integer; must be <= max when both are present.",
      ),
    max: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Upper bound of the range as a non-negative integer; must be >= min when both are present.",
      ),
    unit: salaryUnitSchema,
  })
  .refine(minLteMax, { message: "min must be <= max", path: ["min"] })
  .describe(
    "Salary range in a single ISO 4217 currency (non-negative integers, min <= max); the period is given by `unit` (annual by default).",
  );

export const currentSalarySchema = z
  .strictObject({
    currency: salaryCurrency,
    amount: z
      .number()
      .int()
      .nonnegative()
      .describe("Current annual salary as a non-negative integer in `currency`."),
    provenance: claimProvenance,
  })
  .describe("Current annual salary: a non-negative integer amount in an ISO 4217 currency.");

/**
 * Proficiency on matchwire's neutral 7-level ladder. `"mw7"` is a matchwire
 * identifier: the ladder is concept-level aligned with SFIA's seven levels of
 * responsibility, but the identifier and level descriptions are matchwire's
 * own — SFIA's licensed wording is never stored or quoted (gate decision,
 * 2026-07-02).
 */
export const skillProficiencySchema = z
  .strictObject({
    scale: z
      .literal("mw7")
      .describe(
        'Proficiency scale identifier; only "mw7" (matchwire\'s neutral 7-level responsibility ladder) is defined.',
      ),
    level: z
      .number()
      .int()
      .min(1)
      .max(7)
      .describe(
        "Integer 1-7 on the mw7 ladder: 1 follow, 2 assist, 3 apply, 4 enable, 5 advise, 6 initiate, 7 set strategy. Values outside 1-7 are rejected.",
      ),
  })
  .describe('Structured proficiency: { scale: "mw7", level: 1-7 }.');

/**
 * One skill = one element. `name` is the raw verbatim string as the person stated it — never split on
 * commas/slashes, trimmed only, never normalized away (research 03-skill-ontology §2).
 *
 * A dedicated generative-AI usage field is deliberately NOT modeled: the canonical spelling of that axis is a
 * skill convention — an element whose `name` is the reserved generative-AI usage label, with
 * `proficiency: { scale: "mw7", level: 1-7 }` carrying the ordinal depth and
 * `keywords` carrying concrete techniques (research 03 §10). The convention is authoring guidance only —
 * ingested verbatims are never rewritten to it (§2 raw-verbatim discipline). Revisiting a dedicated field
 * requires a real consumer, such as dogfooding evidence, a matching predicate over registered
 * conditions, or the taxonomy-resolution pipeline defined by ADR-0102.
 */
export const skillSchema = z
  .strictObject({
    name: trimmedNonEmpty(
      "Raw verbatim skill string exactly as stated (trimmed only): one skill per element, never split on commas or slashes, never normalized away.",
    ),
    proficiency: skillProficiencySchema.optional(),
    keywords: z
      .array(z.string().describe("Free-form keyword related to this skill."))
      .optional()
      .describe("Free-form keywords pertaining to this skill."),
    provenance: claimProvenance,
  })
  .describe("A single skill claim with the raw verbatim name and optional structured proficiency.");

/**
 * Language — coded name × common self-assessed ladder (ADR-0174). The name is
 * a {@link languageCodeSchema} member, closing the one previously
 * unstructured half of the row; the level is the ordered 5-tier
 * {@link LANGUAGE_FLUENCY_LEVELS} ladder, aligned rung-for-rung with the
 * job-side requirement ladder. Frameworks and tests are not levels: test
 * passes and scores (JLPT, TOEIC, …) are certificate claims.
 */
export const languageSkillSchema = z
  .strictObject({
    language: languageCodeSchema,
    fluency: z
      .enum(LANGUAGE_FLUENCY_LEVELS)
      .optional()
      .describe(
        "Choose basic, daily, business, fluent or native in increasing order of proficiency. Put test results in certificates.",
      ),
    provenance: claimProvenance,
  })
  .describe(
    "A language code and a self-assessed level. List test results such as JLPT ranks in certificates.",
  );

export const workEntrySchema = z
  .strictObject({
    name: trimmedNonEmpty('Employer / organization name, e.g. "ACME Corp".'),
    position: trimmedNonEmpty('Role title, e.g. "Software Engineer".'),
    department: trimmedNonEmpty(
      'Department within the organization, e.g. "Payments Platform Division".',
    ).optional(),
    team: trimmedNonEmpty(
      'Team within the department, e.g. "Billing Infrastructure Team".',
    ).optional(),
    startDate: isoDate(
      'Start date as ISO 8601 with optional month/day, e.g. "2019", "2019-04", or "2019-04-01".',
    ).optional(),
    endDate: isoDate(
      "End date as ISO 8601 with optional month/day; absent while the position is current.",
    ).optional(),
    current: z
      .boolean()
      .optional()
      .describe(
        "Set current to true for an ongoing job. With a startDate, provide either endDate or current: true.",
      ),
    summary: z.string().optional().describe("Free-text overview of the responsibilities."),
    highlights: z
      .array(z.string().describe("A single accomplishment."))
      .optional()
      .describe("Notable accomplishments in this position."),
    employmentType: employmentTypeSchema
      .optional()
      .describe(
        "Employment type. Use FULL_TIME for regular employment, PART_TIME for part-time work, CONTRACTOR for freelance or contract work, TEMPORARY for fixed-term or dispatch work and INTERN for internships. Omit if undisclosed.",
      ),
    workplaceType: remoteWorkSchema
      .optional()
      .describe(
        "Work arrangement. none means on site, hybrid means partly remote and full means fully remote. Omit if undisclosed.",
      ),
    location: regionCodeSchema
      .optional()
      .describe("Work location as an ISO 3166-2 code such as JP-13. Omit if undisclosed."),
    sideJob: z
      .boolean()
      .optional()
      .describe(
        "Side-job flag: true when this engagement ran alongside a primary job, false when it was the primary engagement. Orthogonal to employmentType — freelance work as the main job is CONTRACTOR + sideJob false. Absent = undisclosed.",
      ),
    url: z
      .url()
      .optional()
      .describe("URL of the organization / employer website (standard JSON Resume slot)."),
    provenance: claimProvenance,
  })
  .describe("One work-history claim (an employment at one organization).");

/**
 * Educational background — mirrors JSON Resume `education`, two-layered on
 * the degree axis (ADR-0176): `studyType` stays the raw verbatim wording (an
 * open vocabulary) while the optional `level` carries the structured rung on
 * the shared ordered ladder. The write choke derives `level` from `studyType`
 * whenever the wording maps (`normalizeEducation`); a mapped wording always
 * owns `level`, so the two layers cannot drift apart.
 */
export const educationEntrySchema = z
  .strictObject({
    institution: trimmedNonEmpty('School / university name, e.g. "University of Tokyo".'),
    area: z.string().optional().describe('Field of study, e.g. "Computer Science".'),
    studyType: z.string().optional().describe('Degree or program type, e.g. "Bachelor".'),
    level: z
      .enum(CANDIDATE_EDUCATION_LEVELS)
      .optional()
      .describe(
        "Education level, in ascending order: high_school, associate (junior, technical or vocational college, including KOSEN), bachelor, master or doctorate. Inferred from studyType when possible. studyType keeps the original wording.",
      ),
    startDate: isoDate(
      'Start date as ISO 8601 with optional month/day, e.g. "2015", "2015-04".',
    ).optional(),
    endDate: isoDate(
      "End date as ISO 8601 with optional month/day; absent while enrolled.",
    ).optional(),
    current: z
      .boolean()
      .optional()
      .describe(
        "Set current to true for ongoing studies. With a startDate, provide either endDate or current: true.",
      ),
    score: z.string().optional().describe('Grade / GPA as free text, e.g. "3.67/4.0".'),
    courses: z
      .array(z.string().describe("A notable course or subject."))
      .optional()
      .describe("Notable courses/subjects taken."),
    url: z.url().optional().describe("URL of the institution website (standard JSON Resume slot)."),
    provenance: claimProvenance,
  })
  .describe("One education-history claim (an enrollment at one institution).");

/**
 * Qualifications — mirrors JSON Resume `certificates`. `expiresAt` and `credentialId` have no standard JSON
 * Resume field and ride the entry's `x_matchwire` at the boundary. No `date` ↔ `expiresAt` ordering refinement:
 * partial-precision dates make ordering ambiguous (same ruling as work `startDate`/`endDate`). `credentialId`
 * is self-reported display data, never a verification lookup key (ADR-0096 stays JSON-Pointer-based).
 */
export const certificateSchema = z
  .strictObject({
    name: trimmedNonEmpty('Certificate name, e.g. "AWS SAA" or "PMP".'),
    date: isoDate("Date awarded as ISO 8601 with optional month/day.").optional(),
    expiresAt: isoDate(
      "Expiration date as ISO 8601 with optional month/day; absent when the certification does not expire or the expiry is unknown.",
    ).optional(),
    issuer: z.string().optional().describe('Issuing organization, e.g. "IPA".'),
    credentialId: trimmedNonEmpty(
      "Credential or license number from the issuer, as printed on the document. No tool issues it.",
    ).optional(),
    url: z.url().optional().describe("URL to the certificate or issuer page."),
    provenance: claimProvenance,
  })
  .describe("One certification claim.");

/** Awards — mirrors JSON Resume `awards`. */
export const awardSchema = z
  .strictObject({
    title: trimmedNonEmpty('Award title, e.g. "CEO Award".'),
    date: isoDate("Date awarded as ISO 8601 with optional month/day.").optional(),
    awarder: z.string().optional().describe("Who granted the award."),
    summary: z.string().optional().describe("What the award was received for."),
    provenance: claimProvenance,
  })
  .describe("One award claim.");

/** Writing and publications — mirrors JSON Resume `publications`. */
export const publicationSchema = z
  .strictObject({
    name: trimmedNonEmpty('Publication title, e.g. "Scaling Payment Infrastructure in Practice".'),
    publisher: z.string().optional().describe('Publisher / venue, e.g. "O\'Reilly".'),
    releaseDate: isoDate("Release date as ISO 8601 with optional month/day.").optional(),
    url: z.url().optional().describe("URL to the publication."),
    summary: z.string().optional().describe("Short free-text description of the publication."),
    provenance: claimProvenance,
  })
  .describe("One publication claim (an authored book, article, paper, or talk write-up).");

/**
 * Project — mirrors the full JSON Resume `projects` shape, including `entity`/`type`/`roles` (import never
 * drops a standard project field). Like work, no `startDate`/`endDate` ordering refinement: partial-precision
 * dates make ordering ambiguous.
 */
export const projectSchema = z
  .strictObject({
    name: trimmedNonEmpty('Project name, e.g. "matchwire" or "internal auth platform renewal".'),
    description: z.string().optional().describe("Short free-text summary of the project."),
    highlights: z
      .array(z.string().describe("A single accomplishment."))
      .optional()
      .describe("Notable accomplishments on this project."),
    keywords: z
      .array(z.string().describe("A technology or theme related to this project."))
      .optional()
      .describe("Keywords (technologies, themes) pertaining to this project."),
    startDate: isoDate(
      'Start date as ISO 8601 with optional month/day, e.g. "2023", "2023-04".',
    ).optional(),
    endDate: isoDate(
      "End date as ISO 8601 with optional month/day; absent while the project is ongoing.",
    ).optional(),
    url: z.url().optional().describe("URL to the project (repository, product page, …)."),
    roles: z
      .array(z.string().describe("A role held on this project."))
      .optional()
      .describe('Roles held on this project, e.g. ["Maintainer", "Team Lead"].'),
    entity: z
      .string()
      .optional()
      .describe("Entity the project belongs to, e.g. an employer or community name."),
    type: z
      .string()
      .optional()
      .describe('Free-text project type, e.g. "application", "library", "volunteering".'),
    provenance: claimProvenance,
  })
  .describe("One project claim (OSS, side project, or notable engagement).");

/** Volunteer — mirrors JSON Resume `volunteer`. */
export const volunteerEntrySchema = z
  .strictObject({
    organization: trimmedNonEmpty('Organization name, e.g. "Code for Japan".'),
    position: z.string().optional().describe('Role title, e.g. "Organizer".'),
    url: z.url().optional().describe("URL of the organization website."),
    startDate: isoDate(
      'Start date as ISO 8601 with optional month/day, e.g. "2021", "2021-04".',
    ).optional(),
    endDate: isoDate(
      "End date as ISO 8601 with optional month/day; absent while the engagement is current.",
    ).optional(),
    summary: z.string().optional().describe("Free-text overview of the volunteer work."),
    highlights: z
      .array(z.string().describe("A single accomplishment."))
      .optional()
      .describe("Notable accomplishments in this engagement."),
    provenance: claimProvenance,
  })
  .describe("One volunteer-work claim (an engagement at one organization).");

/**
 * Interests — mirrors JSON Resume `interests`. Carries provenance: "I am interested in X" is a self-reported
 * claim about the person, keeping the invariant that only link-only entries (`basics.profiles`) go without
 * provenance.
 */
export const interestSchema = z
  .strictObject({
    name: trimmedNonEmpty('Interest name, e.g. "distributed systems" or "Generative AI".'),
    keywords: z
      .array(z.string().describe("A free-form keyword related to this interest."))
      .optional()
      .describe("Free-form keywords pertaining to this interest."),
    provenance: claimProvenance,
  })
  .describe("One interest claim (a topic or cause the candidate cares about).");

/** Related links — mirrors JSON Resume `basics.profiles` (no provenance: a link, not a claim). */
export const socialProfileSchema = z
  .strictObject({
    network: trimmedNonEmpty('Network / site name, e.g. "GitHub".'),
    username: z.string().optional().describe("Username on the network."),
    url: z.url().optional().describe("URL to the profile page."),
  })
  .describe("One external profile link (GitHub, LinkedIn, portfolio, …).");

/**
 * Desired employment types — the forms the candidate accepts when MOVING to a
 * new primary job, over the shared closed {@link employmentTypeSchema}
 * vocabulary (the mirror of `JobPosting.employmentType`). A mobility-dependent
 * axis, not an intent field: while `mobility` is `"not_looking"` the value is
 * not used for matching but IS retained. No string ceiling — the enum is
 * pattern-bounded (the `CANDIDATE_PROFILE_STRING_LIMITS` posture).
 *
 * Non-empty: `[]` no longer spells "not limiting by employment
 * type" — a present list carries at least one form, and "not limiting" is
 * expressed by selecting every form. The `min(1)` rides the canonical schema
 * (not only the write boundary) because the 0170 backfill rewrote every
 * stored absent/`[]` to `["FULL_TIME"]`, so stored documents still read
 * back; absent stays legal (a fresh sign-up stores no conditions).
 */
export const desiredEmploymentTypesSchema = z
  .array(employmentTypeSchema)
  .min(1)
  .max(5)
  .refine((values) => new Set(values).size === values.length, {
    message: "Employment types must be unique",
  })
  .describe(
    'Desired employment types: the employment forms the person accepts when moving to a new primary job, from the shared vocabulary ("FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"), unique, in the order stated, at least one (an EMPTY array is rejected — "not limiting" is spelled by selecting every form). A mobility-dependent axis: while mobility is "not_looking" the value is not used for matching (it is retained). Orthogonal to sideJobDesire: the side-job axis stays binary and never carries a form.',
  );

/** Interest in side work — the side-job axis of intent, orthogonal to `mobility`. */
export const sideJobDesireSchema = z
  .enum(["not_open", "open"])
  .describe('Side-job desire: "open" or "not_open". Orthogonal to mobility.');
export type SideJobDesire = z.infer<typeof sideJobDesireSchema>;

/**
 * Availability window (working conditions): when and how much the candidate can work. Mutable preference
 * only — `earliestStartDate` echoes into `availability_signals.effective_from` on intent saves; `weeklyHours`
 * is never captured.
 */
export const availabilityWindowSchema = z
  .strictObject({
    earliestStartDate: isoDate(
      'Earliest start date as ISO 8601 with optional month/day, e.g. "2026-10" or "2026-10-01".',
    ).optional(),
    weeklyHours: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Available hours per week as a positive integer."),
  })
  .describe("Availability window: earliest start date and weekly available hours (both optional).");
export type AvailabilityWindow = z.infer<typeof availabilityWindowSchema>;

/**
 * Identity basics — the PII compartment: `anonymousCandidateProfileSchema`
 * omits `basics` wholesale (ADR-0067), so everything here is invisible to
 * anonymous/pseudonymous viewers by construction.
 *
 * Contact channels are deliberately NOT modeled: PII minimization is the
 * standing posture (ADR-0092/0093), the verified authentication email is the
 * identity source of truth outside this profile and is projected only at an
 * authorized self-export boundary, the verified phone number lives on the
 * account as a setting (`persons.phone`) — never inside this
 * document — and JSON
 * Resume `basics.email` / `basics.phone` stay documented-lossy dropped on
 * import. The finer-grained
 * standard address keys (`location.address` / `city` / `postalCode`) are
 * rejected for the same reason. The SMS consumers (verification today;
 * 2FA and reminders as they arrive) read the account column, so no
 * profile-side consumer exists — the posture holds.
 *
 * `basics.image` is deliberately NOT modeled either: a face
 * photo URL is a proxy for protected attributes, and adopting it would make
 * that proxy first-class profile data — the same indirect-discrimination
 * posture that bans proxy search facets (ADR-0093). The standard
 * `basics.image` stays documented-lossy dropped on JSON Resume import.
 */
export const candidateBasicsSchema = z
  .strictObject({
    // Optional: sign-up collects no name, so an absent key is
    // the canonical "not entered yet" (an empty string stays rejected — one
    // spelling per state). The name arrives through profile manual input.
    name: trimmedNonEmpty("Full display name.").optional(),
    label: z.string().optional().describe('Short headline, e.g. "Web Developer".'),
    summary: z.string().optional().describe("Short free-text biography."),
    url: z.url().optional().describe("Personal website / homepage URL."),
    profiles: z
      .array(socialProfileSchema)
      .optional()
      .describe("Links to the person's profiles on other sites."),
    location: z
      .strictObject({
        countryCode: countryCodeSchema
          .optional()
          .describe('Residence country as ISO 3166-1 alpha-2, e.g. "JP".'),
        region: regionCodeSchema
          .optional()
          .describe('Residence subdivision as ISO 3166-2, e.g. "JP-13" (Tokyo).'),
      })
      .refine((location) => location.countryCode !== undefined || location.region !== undefined, {
        message:
          "location requires at least one of countryCode/region — a present-but-empty location would be a second spelling of undisclosed",
      })
      .refine(
        (location) =>
          location.countryCode === undefined ||
          location.region === undefined ||
          location.region.startsWith(`${location.countryCode}-`),
        { message: "region must be a subdivision of countryCode (ISO 3166-2 prefix match)" },
      )
      .optional()
      .describe(
        "Current residence as ISO codes: countryCode (3166-1 alpha-2) and/or region (3166-2), at least one required; when both are present the region must belong to the country. Absent = undisclosed. Finer-grained address data (address/city/postalCode) is deliberately not modeled.",
      ),
  })
  .describe("Identity basics; every field is optional (an absent `name` means not entered yet).");

/**
 * The canonical candidate profile: matchwire's own strict, versioned contract with the JP negotiation variables
 * as first-class fields.
 *
 * Desired occupations are modeled as the ADDITIVE `desiredOccupations` axis because a structured consumer exists
 * in the count predicates (ADR-0102). The raw-verbatim discipline still holds for everything else: the raw
 * occupation verbatims in `work[].position` and `basics.label` are never destroyed or rewritten (research 03
 * §9), occupation-axis RANKING stays content-RRF over those raw strings (ADR-0072/0104 — `desiredOccupations`
 * codes are predicate-only), and the taxonomy choice is ADR-0102's (canonical = ESCO occupation URIs; O*NET-SOC
 * as a schema.org/Google Jobs projection bridge; JSOC as JP-domestic auxiliary).
 *
 * Third-party recommendations (JSON Resume `references[]` / referral comments / endorsements) are likewise
 * deliberately NOT modeled as a profile section because testimony is a third trust category orthogonal to both
 * provenance and verification — not a fourth provenance value — and this self-authored document cannot carry
 * other-authored text without counterfeiting a trust class nothing backs (the same principle as the
 * `self_verification` refusal: nobody mints trust for their own claims). If a recommendation system is ever
 * built it is a DB relation (recommender person FK, dual human-UI consent, CASCADE on recommender erasure) with
 * an export-only projection to the standard `references[]` slot — never a schema section here (research 07 §9).
 * Revisiting requires a member-to-member identity graph or a real testimony consumer.
 */
const candidateProfileObject = z
  .strictObject({
    schemaVersion: schemaVersionV4Schema,
    basics: candidateBasicsSchema,
    work: z.array(workEntrySchema).optional().describe("Work history, one claim per employment."),
    education: z
      .array(educationEntrySchema)
      .optional()
      .describe("Education history, one claim per enrollment."),
    skills: z
      .array(skillSchema)
      .optional()
      .describe("Skill claims, one raw verbatim skill per element."),
    languages: z
      .array(languageSkillSchema)
      .optional()
      .describe("Language abilities: coded language × common fluency tier."),
    certificates: z.array(certificateSchema).optional().describe("Certification claims."),
    awards: z.array(awardSchema).optional().describe("Award claims."),
    publications: z
      .array(publicationSchema)
      .optional()
      .describe("Publication claims (books, articles, papers, talks)."),
    projects: z
      .array(projectSchema)
      .optional()
      .describe("Project claims (OSS, side projects, notable engagements)."),
    volunteer: z
      .array(volunteerEntrySchema)
      .optional()
      .describe("Volunteer-work claims, one per engagement."),
    interests: z.array(interestSchema).optional().describe("Interest claims (topics and causes)."),
    desiredSalaries: desiredSalariesSchema.optional(),
    currentSalary: currentSalarySchema.optional(),
    mobility: z
      .enum(MOBILITY_LEVELS)
      .optional()
      .describe(
        'Mobility: the ordered 3-level job-change intent ("not_looking" < "open_to_move" < "actively_looking"). Side-job interest is the separate sideJobDesire field, never a mobility value.',
      ),
    sideJobDesire: sideJobDesireSchema.optional(),
    openToWork: z
      .boolean()
      .optional()
      .describe(
        "Whether others can see the person's job search intention. Missing means false. The value follows mobility and is true for open_to_move or actively_looking.",
      ),
    availability: availabilityWindowSchema.optional(),
    // Omit this field until a location is set. A present list must be nonempty on both
    // reads and writes.
    desiredLocations: z
      .array(locationPreferenceSchema)
      .min(1)
      .optional()
      .describe(
        'Desired work locations: a mixed list of whole countries (ISO 3166-1 alpha-2, e.g. "US") and/or regions (ISO 3166-2 subdivisions, e.g. "JP-13"), e.g. ["US", "JP-13"], at least one (an EMPTY array is rejected — absent is the one spelling of "not yet set", and a person with no desired locations enters no new matching).',
      ),
    desiredOccupations: occupationListSchema(DESIRED_OCCUPATIONS_CEILING)
      .optional()
      .describe(
        "Desired occupations in order, each with a unique ID and an optional display name. An empty or omitted list places no restriction on occupation.",
      ),
    desiredOfficeFrequency: desiredOfficeFrequencySchema.optional(),
    desiredEmploymentTypes: desiredEmploymentTypesSchema.optional(),
  })
  .describe(
    "Candidate profile. schemaVersion identifies the format. Unknown fields are rejected at every level.",
  );

/** The profile, declared as the candidate's text: every field below is what the person wrote or approved. */
export const candidateProfileSchema = writtenBy("candidate", candidateProfileObject);

/**
 * Engineering ceiling for entry-level free text (`work[].summary`,
 * `projects[].description`, and the other per-entry prose slots) — a
 * deliberate deviation above the MEDIUM tier: one entry's prose is the same
 * rank of document as the self-introduction, so it shares
 * {@link BASICS_SUMMARY_MAX_LENGTH}'s value. Enforced only in
 * {@link candidateProfileWriteSchema}; never surfaced as a "limit" in copy.
 */
export const RESUME_ENTRY_TEXT_MAX_LENGTH = 2_000;

/**
 * Path → ceiling table driving {@link candidateProfileWriteSchema} (ADR-0153).
 * The single source for both the write refinement and the length-error copy
 * (via `stringLimitForPath`); tests iterate it, so an entry is never
 * asserted twice. Pattern-bounded fields (ISO dates, region codes, enums)
 * carry no rule — their regex already bounds them.
 */
export const CANDIDATE_PROFILE_STRING_LIMITS: ReadonlyArray<StringLimitRule> = [
  { path: ["basics", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["basics", "label"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["basics", "summary"], max: BASICS_SUMMARY_MAX_LENGTH },
  { path: ["basics", "url"], max: URL_MAX_LENGTH },
  { path: ["basics", "profiles", "*", "network"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["basics", "profiles", "*", "username"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["basics", "profiles", "*", "url"], max: URL_MAX_LENGTH },
  { path: ["work", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["work", "*", "position"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["work", "*", "department"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["work", "*", "team"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["work", "*", "summary"], max: RESUME_ENTRY_TEXT_MAX_LENGTH },
  { path: ["work", "*", "highlights", "*"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["work", "*", "url"], max: URL_MAX_LENGTH },
  { path: ["education", "*", "institution"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["education", "*", "area"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["education", "*", "studyType"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["education", "*", "score"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["education", "*", "courses", "*"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["education", "*", "url"], max: URL_MAX_LENGTH },
  { path: ["skills", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["skills", "*", "keywords", "*"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["certificates", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["certificates", "*", "issuer"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["certificates", "*", "credentialId"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["certificates", "*", "url"], max: URL_MAX_LENGTH },
  { path: ["awards", "*", "title"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["awards", "*", "awarder"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["awards", "*", "summary"], max: RESUME_ENTRY_TEXT_MAX_LENGTH },
  { path: ["publications", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["publications", "*", "publisher"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["publications", "*", "url"], max: URL_MAX_LENGTH },
  { path: ["publications", "*", "summary"], max: RESUME_ENTRY_TEXT_MAX_LENGTH },
  { path: ["projects", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["projects", "*", "description"], max: RESUME_ENTRY_TEXT_MAX_LENGTH },
  { path: ["projects", "*", "highlights", "*"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["projects", "*", "keywords", "*"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["projects", "*", "roles", "*"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["projects", "*", "url"], max: URL_MAX_LENGTH },
  { path: ["projects", "*", "entity"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["projects", "*", "type"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["volunteer", "*", "organization"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["volunteer", "*", "position"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["volunteer", "*", "url"], max: URL_MAX_LENGTH },
  { path: ["volunteer", "*", "summary"], max: RESUME_ENTRY_TEXT_MAX_LENGTH },
  { path: ["volunteer", "*", "highlights", "*"], max: STRING_MEDIUM_MAX_LENGTH },
  { path: ["interests", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["interests", "*", "keywords", "*"], max: STRING_SHORT_MAX_LENGTH },
  { path: ["desiredOccupations", "*", "name"], max: STRING_SHORT_MAX_LENGTH },
];

/**
 * The period-completion refusal's stable message: the web tier
 * discriminates this write-boundary `custom` issue by EXACT message (the
 * fold-duplicate pattern) to select translated copy, so the wording is part
 * of the contract — change it only with that consumer.
 */
export const PERIOD_COMPLETION_MESSAGE =
  "an entry with a startDate must carry exactly one of endDate / current: true — set current: true while ongoing, or set the endDate";

const PERIOD_RULE_SECTIONS = ["work", "education"] as const;

/**
 * Require a dated work or education entry to specify either an end date or ongoing work
 * or study. A start date alone would make unfinished input indistinguishable from an
 * ongoing period. Leave undated entries alone.
 */
function addPeriodCompletionIssues(
  context: {
    addIssue: (issue: { code: "custom"; path: Array<string | number>; message: string }) => void;
  },
  profile: { work?: readonly WorkEntry[]; education?: readonly EducationEntry[] },
): void {
  for (const section of PERIOD_RULE_SECTIONS) {
    const sectionEntries = profile[section] ?? [];
    sectionEntries.forEach((entry, index) => {
      if (entry.startDate === undefined) return;
      const ended = entry.endDate !== undefined;
      const ongoing = entry.current === true;
      if (ended === ongoing) {
        context.addIssue({
          code: "custom",
          path: [section, index],
          message: PERIOD_COMPLETION_MESSAGE,
        });
      }
    });
  }
}

/**
 * Write-boundary variant of the canonical contract: adds ceilings that the
 * read contract cannot carry (additive-only freeze — stored documents predate
 * them and must always read back), plus fold uniqueness over skill names
 * (stored fold-duplicate profiles predate the rule the same way)
 * and over certificate names (the certificate twin), plus period
 * completion over work/education (stored start-only documents
 * predate the rule and self-heal via `normalizePeriods` in the write chokes
 * before this schema runs). Write chokes
 * validate NEW documents with this schema; read paths keep parsing with
 * {@link candidateProfileSchema}.
 */
export const candidateProfileWriteSchema = candidateProfileSchema
  // The occupation element is the canonical one (`name` optional): a writer
  // may hand a display name over, and the save choke stores the number alone.
  .superRefine((profile, context) => {
    addStringLimitIssues(context, profile, CANDIDATE_PROFILE_STRING_LIMITS);
    addSkillFoldDuplicateIssues(
      context,
      "skills",
      (profile.skills ?? []).map((skill) => skill.name),
    );
    addCertificateFoldDuplicateIssues(
      context,
      "certificates",
      (profile.certificates ?? []).map((entry) => entry.name),
    );
    addPeriodCompletionIssues(context, profile);
  });

export type CandidateProfile = z.infer<typeof candidateProfileSchema>;
export type WorkEntry = z.infer<typeof workEntrySchema>;
export type EducationEntry = z.infer<typeof educationEntrySchema>;
export type Certificate = z.infer<typeof certificateSchema>;
export type Award = z.infer<typeof awardSchema>;
export type Publication = z.infer<typeof publicationSchema>;
export type Project = z.infer<typeof projectSchema>;
export type VolunteerEntry = z.infer<typeof volunteerEntrySchema>;
export type SocialProfile = z.infer<typeof socialProfileSchema>;
export type Skill = z.infer<typeof skillSchema>;
export type SkillProficiency = z.infer<typeof skillProficiencySchema>;
export type LanguageSkill = z.infer<typeof languageSkillSchema>;
export type SalaryRange = z.infer<typeof salaryRangeSchema>;
export type CurrentSalary = z.infer<typeof currentSalarySchema>;
