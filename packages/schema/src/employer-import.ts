import { z } from "zod";
import { TRIMMED_NON_EMPTY_PATTERN } from "./candidate";
import { normalizeForIdentity } from "./candidate-conflicts";
import {
  COMPANY_INTRO_MAX_LENGTH,
  COMPANY_SHORT_TEXT_MAX_LENGTH,
  companyFactSchema,
  companyLinkSchema,
  companyProfileSchema,
} from "./company-profile";
import { importDraftResolutionSchema } from "./import-source";
import type { StringLimitRule } from "./string-limits";

/**
 * Employer-import contracts: the vocabulary of one `organization_import_sources` row's draft — the fragment a
 * processed source grows for the COMPANY face (`/company`: intro / facts / links) or the JOB face
 * (`/jobs/:jobId/brief`: description + the two skill lanes), plus the review's consumption record.
 *
 * The face is decided by the ROW (`job_id` null = company, non-null = job), never by the payload: the worker
 * parses the model answer with the face's own schema, so a fragment can never stand on the wrong face. Row
 * lifecycle / failure vocabulary are SHARED with the candidate import tray (`importSourceStatusSchema` /
 * `importSourceErrorCodeSchema`) — same feature, same shape; only the draft contract differs because the
 * canonical documents differ.
 *
 * Like the candidate tray, the draft is the organization's own working state: it never reaches
 * `organization_profiles` or `jobs.posting` except through a human's three review operations. Nothing is
 * confirmed automatically: the worker has no write path to either canonical document.
 */

/**
 * One employer tray row points to a PDF/URL, carries pasted text, or references
 * a connector pick (a Drive file / Notion page id) — never LAPRAS or JSON Resume.
 */
export const orgImportSourceKindSchema = z.enum([
  "url",
  "file_document",
  "pasted_text",
  "google_drive_file",
  "notion_page",
]);
export type OrgImportSourceKind = z.infer<typeof orgImportSourceKindSchema>;

/**
 * External-source connector providers the employer tray can pick from — one
 * organization-scoped OAuth connection per provider (ADR-0148). Additive-only.
 */
export const importConnectorProviderSchema = z.enum(["google_drive", "notion"]);
export type ImportConnectorProvider = z.infer<typeof importConnectorProviderSchema>;

/** provider → the tray row kind its picks register as (`ref` = the provider's file/page id). */
export const CONNECTOR_SOURCE_KINDS = {
  google_drive: "google_drive_file",
  notion: "notion_page",
} as const satisfies Record<ImportConnectorProvider, OrgImportSourceKind>;

// --- Extraction ceilings ------------------------------------------
// Named so the per-face `StringLimitRule` tables below and the fragment
// schemas share ONE constant per ceiling — the boundary tests pin the pair at
// max / max+1 so they cannot drift.

/** One private-brief candidate's ceiling (see `briefCandidateSchema`). */
export const JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH = 2_000;

/** Job-description draft ceiling — the same rank as the company intro (one whole Markdown document). */
export const JOB_IMPORT_DESCRIPTION_MAX_LENGTH = 20_000;

/** One skill chip's ceiling (verbatim term, one line). */
export const JOB_IMPORT_SKILL_MAX_LENGTH = 200;

/** One open question's ceiling (a short question, not a paragraph). */
export const JOB_IMPORT_OPEN_QUESTION_MAX_LENGTH = 300;

/** Job-face array ceilings (engineering validation only — never UI copy). */
export const JOB_IMPORT_SKILLS_MAX_ITEMS = 30;
export const JOB_IMPORT_OPEN_QUESTIONS_MAX_ITEMS = 10;

/** Company-face array ceilings — the canonical profile's own numbers. */
export const COMPANY_IMPORT_FACTS_MAX_ITEMS = 50;
export const COMPANY_IMPORT_LINKS_MAX_ITEMS = 20;

/**
 * The COMPANY-face fragment: material for the intro / facts / links cards.
 * Value constraints reuse the canonical `companyProfileSchema` field schemas
 * — a fragment entry is always a valid canonical entry, so review→apply
 * never re-shapes data. Attribution lives on the tray row (`label`) alone —
 * a confirmed fact has no provenance field to stamp (D-156).
 */
export const companyImportFragmentSchema = z.strictObject({
  intro: companyProfileSchema.shape.intro,
  facts: z.array(companyFactSchema).min(1).max(COMPANY_IMPORT_FACTS_MAX_ITEMS).optional(),
  links: z.array(companyLinkSchema).min(1).max(COMPANY_IMPORT_LINKS_MAX_ITEMS).optional(),
});
export type CompanyImportFragment = z.infer<typeof companyImportFragmentSchema>;

/**
 * One private-brief candidate's ceiling: far narrower than the brief field
 * ceiling (10,000) because a preview candidate must stay humanly readable in
 * one sitting — the extractor condenses, the human decides.
 */
const briefCandidateSchema = z
  .string()
  .regex(TRIMMED_NON_EMPTY_PATTERN)
  .max(JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH);

/**
 * The JOB-face fragment: a job-description Markdown draft (canonical four-section heading vocabulary only —
 * the prompt fixes the section names, never free ones), the two skill chip lanes, the four private-brief
 * candidate fields (internal judgments the material explicitly states — never guesses), and `openQuestions`
 * (what the material leaves unanswered or contradicts in itself). The strict object rejects any key outside
 * this enumeration — extraction never grows the brief vocabulary.
 */
export const jobImportFragmentSchema = z.strictObject({
  description: z
    .string()
    .regex(TRIMMED_NON_EMPTY_PATTERN)
    .max(JOB_IMPORT_DESCRIPTION_MAX_LENGTH)
    .optional(),
  skillsRequired: z
    .array(z.string().regex(TRIMMED_NON_EMPTY_PATTERN).max(JOB_IMPORT_SKILL_MAX_LENGTH))
    .min(1)
    .max(JOB_IMPORT_SKILLS_MAX_ITEMS)
    .optional(),
  skillsPreferred: z
    .array(z.string().regex(TRIMMED_NON_EMPTY_PATTERN).max(JOB_IMPORT_SKILL_MAX_LENGTH))
    .min(1)
    .max(JOB_IMPORT_SKILLS_MAX_ITEMS)
    .optional(),
  meetCriteria: briefCandidateSchema.optional(),
  declineCriteria: briefCandidateSchema.optional(),
  salaryLatitude: briefCandidateSchema.optional(),
  talkingPoints: briefCandidateSchema.optional(),
  openQuestions: z
    .array(z.string().regex(TRIMMED_NON_EMPTY_PATTERN).max(JOB_IMPORT_OPEN_QUESTION_MAX_LENGTH))
    .min(1)
    .max(JOB_IMPORT_OPEN_QUESTIONS_MAX_ITEMS)
    .optional(),
});
export type JobImportFragment = z.infer<typeof jobImportFragmentSchema>;

/**
 * The job face's write-boundary length rules (ADR-0153 transplanted):
 * one rule per ruled string in `jobImportFragmentSchema`, sharing the schema's
 * own constants. The import worker measures the FIRST answer against this
 * table to arbitrate the single strengthened re-extraction, then drops
 * still-over fields field-granularly — never a truncation.
 */
export const JOB_IMPORT_STRING_LIMITS: readonly StringLimitRule[] = [
  { path: ["description"], max: JOB_IMPORT_DESCRIPTION_MAX_LENGTH },
  { path: ["skillsRequired", "*"], max: JOB_IMPORT_SKILL_MAX_LENGTH },
  { path: ["skillsPreferred", "*"], max: JOB_IMPORT_SKILL_MAX_LENGTH },
  { path: ["meetCriteria"], max: JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH },
  { path: ["declineCriteria"], max: JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH },
  { path: ["salaryLatitude"], max: JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH },
  { path: ["talkingPoints"], max: JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH },
  { path: ["openQuestions", "*"], max: JOB_IMPORT_OPEN_QUESTION_MAX_LENGTH },
];

/**
 * The company face's write-boundary length rules. `links[*].url`
 * carries NO rule: `z.url()` has no length ceiling, so no length-failure band
 * exists for it — URL repair/drop is `normalizeUrlFields`' seat.
 */
export const COMPANY_IMPORT_STRING_LIMITS: readonly StringLimitRule[] = [
  { path: ["intro"], max: COMPANY_INTRO_MAX_LENGTH },
  { path: ["facts", "*", "label"], max: COMPANY_SHORT_TEXT_MAX_LENGTH },
  { path: ["facts", "*", "value"], max: COMPANY_SHORT_TEXT_MAX_LENGTH },
  { path: ["links", "*", "label"], max: COMPANY_SHORT_TEXT_MAX_LENGTH },
];

/**
 * Per-face array ceilings for the deterministic clamp: an
 * over-long ARRAY keeps its first N items (item drop is allowed, string
 * truncation is not — ADR-0153). Shares the schemas' own constants.
 */
export const JOB_IMPORT_ARRAY_LIMITS: Readonly<Record<string, number>> = {
  skillsRequired: JOB_IMPORT_SKILLS_MAX_ITEMS,
  skillsPreferred: JOB_IMPORT_SKILLS_MAX_ITEMS,
  openQuestions: JOB_IMPORT_OPEN_QUESTIONS_MAX_ITEMS,
};

export const COMPANY_IMPORT_ARRAY_LIMITS: Readonly<Record<string, number>> = {
  facts: COMPANY_IMPORT_FACTS_MAX_ITEMS,
  links: COMPANY_IMPORT_LINKS_MAX_ITEMS,
};

/**
 * Either face's fragment. An EMPTY fragment (`{}`) is valid on both faces —
 * "the source said nothing usable" — and grows zero drafts either way, so
 * the union's first-match ambiguity is harmless; non-empty fragments are
 * disjoint by construction (strict objects, distinct keys).
 */
export const employerImportFragmentSchema = z.union([
  companyImportFragmentSchema,
  jobImportFragmentSchema,
]);
export type EmployerImportFragment = z.infer<typeof employerImportFragmentSchema>;

/**
 * The `draft` column payload of `organization_import_sources`: the grown
 * fragment plus the review's per-entry consumption record (`resolved`,
 * keyed by the closed entry-key vocabulary below).
 */
export const employerImportDraftSchema = z.strictObject({
  fragment: employerImportFragmentSchema,
  resolved: z.record(z.string(), importDraftResolutionSchema),
});
export type EmployerImportDraft = z.infer<typeof employerImportDraftSchema>;

// --- Closed entry-key vocabulary -------------------------------------------
// Company face: `intro` / `fact:<normalized label>` / `link:<url>`.
// Job face: `description` / `skills:required` / `skills:preferred` /
// `brief:<field>` (the four private-brief candidates) /
// `question:<normalized text>` (open questions).

/** The single intro draft's key (one per review — later sources dedupe). */
export const COMPANY_IMPORT_INTRO_KEY = "intro";

/** One fact draft's key: identity = the NFKC/trim/casefold-normalized label. */
export function companyFactEntryKey(label: string): string {
  return `fact:${normalizeForIdentity(label)}`;
}

/** One link draft's key: identity = the exact URL. */
export function companyLinkEntryKey(url: string): string {
  return `link:${url}`;
}

/** The job face's three fixed public-posting entry keys (whole-field drafts, no item granularity). */
export const JOB_IMPORT_ENTRY_KEYS = {
  description: "description",
  skillsRequired: "skills:required",
  skillsPreferred: "skills:preferred",
} as const;

/** The four private-brief candidate entry keys (whole-field drafts, `brief:` namespace). */
export const JOB_BRIEF_IMPORT_ENTRY_KEYS = {
  meetCriteria: "brief:meetCriteria",
  declineCriteria: "brief:declineCriteria",
  salaryLatitude: "brief:salaryLatitude",
  talkingPoints: "brief:talkingPoints",
} as const;

/** One open question's key: identity = the NFKC/trim/casefold-normalized question text. */
export function jobImportQuestionEntryKey(text: string): string {
  return `question:${normalizeForIdentity(text)}`;
}

// --- Job-face review input --------------------------------------------------

/** One drafted job-face source entering the review, with its consumption record. */
export interface JobImportSourceInput {
  sourceId: string;
  /** Display attribution (file name / URL / paste label) — carried into the source line. */
  label: string;
  fragment: JobImportFragment;
  /** Entries already applied or dismissed — skipped entirely (no reappearance). */
  resolved?: Partial<Record<string, "applied" | "dismissed">>;
}
