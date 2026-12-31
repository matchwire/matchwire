import { z } from "zod";
import type {
  Award,
  CandidateProfile,
  Certificate,
  EducationEntry,
  LanguageSkill,
  Project,
  Publication,
  VolunteerEntry,
  WorkEntry,
} from "./candidate";
import type { AnonymousCandidateProfile } from "./disclosure";
import type { JobPosting } from "./job";
import { type FrameProfileInput, frameFromProfile, type JobFrame } from "./job-frame";
import { resolveLanguageTier } from "./language-catalog";
import { languageFluencyLabel } from "./language-fluency";
import { languageName } from "./language-names";
import type { SupportedLocale } from "./person-settings";
import { skillProficiencyTierLabel } from "./skill-proficiency";
import {
  type UnansweredQuestionSectionId,
  unansweredRequirementFactSchema,
} from "./unanswered-facts";

/**
 * One assessment row holds material gaps and unanswered facts.
 * Keep conversation replies and application drafts separate from the assessment.
 */

/**
 * Where a material comes from. Closed — fit evidence naming anything else is dropped, never
 * seated. The posting, the person's own profile and the frame derived from it; never a chat.
 */
export const ASSESSMENT_MATERIAL_KINDS = ["posting", "profile", "frame"] as const;
export const assessmentMaterialKindSchema = z.enum(ASSESSMENT_MATERIAL_KINDS);
export type AssessmentMaterialKind = z.infer<typeof assessmentMaterialKindSchema>;

/**
 * The empty material slots. Closed vocabulary — a gap is NOT a stop condition (PRD decision log Q3): the assessment
 * still runs, records its gaps, and feeds them to the ask rules.
 */
export const ASSESSMENT_GAP_KINDS = [
  "work_history",
  "skills",
  "salary_desire",
  "locations",
  "summary",
  "languages",
  "education",
  "certificates",
] as const;
export const assessmentGapKindSchema = z.enum(ASSESSMENT_GAP_KINDS);
export type AssessmentGapKind = z.infer<typeof assessmentGapKindSchema>;

/**
 * Which profile section an empty material slot points at — the bridge from the assessment's gap vocabulary to
 * the completeness sections the ask rules target. Total over {@link ASSESSMENT_GAP_KINDS}, so a new
 * gap kind cannot be added without deciding what it asks the seeker for.
 */
export const ASSESSMENT_GAP_SECTIONS: Record<AssessmentGapKind, UnansweredQuestionSectionId> = {
  work_history: "work",
  skills: "skills",
  salary_desire: "desiredSalary",
  locations: "desiredLocations",
  summary: "basics",
  languages: "languages",
  education: "education",
  certificates: "certificates",
};

/**
 * The empty material slots the suggestion engine serves as FACTS: an empty skills section
 * ("no comparison was made") and an unset desired salary. The other slots are recorded for the model's
 * material and never asked for here — work history and locations are the home page's own guidance, the
 * self-introduction is never asked for, and languages / education / certificates are asked for only when a
 * posting actually requires them (the records of `unanswered-facts.ts`).
 */
export const SUGGESTED_ASSESSMENT_GAP_KINDS = [
  "skills",
  "salary_desire",
] as const satisfies readonly AssessmentGapKind[];
export type SuggestedAssessmentGapKind = (typeof SUGGESTED_ASSESSMENT_GAP_KINDS)[number];

/**
 * Whether a recorded gap still stands against the CURRENT profile — the read-time half of
 * "honoring a request settles it" (ADR-0160): an assessment run re-records only when the pair's digest
 * moves, so the reader checks the section itself and a fact the person has since written serves nothing.
 * The same emptiness {@link emptyAssessmentGaps} records at write time, on one slot.
 */
export function assessmentGapStands(
  kind: SuggestedAssessmentGapKind,
  profile: FrameProfileInput & Pick<CandidateProfile, "skills">,
): boolean {
  switch (kind) {
    // The materials' own projection (blank names are not skills), so this face and the asked-fact face
    // (`emptyAskableSections`) can never disagree about whether the section is empty.
    case "skills":
      return projectedSkillNames(profile).length === 0;
    case "salary_desire":
      return frameFromProfile(profile).salaryRows.length === 0;
  }
}

/** One material handed to the model, addressed by a stable ref (`posting:excerpt`, `profile:work[0]`, …). */
export const assessmentMaterialSchema = z.strictObject({
  kind: assessmentMaterialKindSchema,
  ref: z.string().min(1),
  text: z.string().min(1),
});
export type AssessmentMaterial = z.infer<typeof assessmentMaterialSchema>;

/**
 * The keys of one assessment row's body (`candidate_job_assessments.payload`) — ONE shape behind two faces.
 * The write face ({@link candidateJobAssessmentPayloadSchema}) refuses a key outside it, so a writer that
 * reintroduces a retired key fails before the transaction; the read face
 * ({@link storedCandidateJobAssessmentPayloadSchema}) drops a key outside it, so a row written while a
 * since-retired key was still in the contract keeps reading. The two faces run the SAME checks on the keys
 * of the shape.
 */
const candidateJobAssessmentPayloadShape = {
  gaps: z.array(assessmentGapKindSchema),
  // The unanswered-fact records ride the same additive-optional style: legacy rows stay
  // parseable and readers fold absence to [] (`unansweredOf`). Requirement facts in posting-axis order —
  // the suggestion engine folds them per fact.
  // Element-tolerant on purpose: a stored record the CURRENT vocabulary no longer admits (a kind retired
  // or a section id renamed after the row was written) is dropped here instead of failing the whole
  // payload — the write side's seating drop philosophy applied to the read side, so a vocabulary change
  // never crashes a serve and the stale record silently expires with the pair's next digest-driven re-run.
  unanswered: z
    .array(z.unknown())
    .transform((records) =>
      records.flatMap((record) => {
        const parsed = unansweredRequirementFactSchema.safeParse(record);
        return parsed.success ? [parsed.data] : [];
      }),
    )
    .optional(),
};

/** The WRITE contract of one assessment row: strict — a key outside the shape is refused. */
export const candidateJobAssessmentPayloadSchema = z.strictObject(
  candidateJobAssessmentPayloadShape,
);
export type CandidateJobAssessmentPayload = z.infer<typeof candidateJobAssessmentPayloadSchema>;

/**
 * The reader drops unknown keys from older payloads. It still rejects an invalid value
 * for a known key, such as an unsupported gap, just as the writer does.
 */
export const storedCandidateJobAssessmentPayloadSchema = z.object(
  candidateJobAssessmentPayloadShape,
);

/** Per-material excerpt ceiling — the prompt stays bounded whatever a posting or a work entry contains. */
export const ASSESSMENT_MATERIAL_MAX_LENGTH = 1_200;
/** How many work entries are projected (newest-first as authored); the rest are not materials, so unciteable. */
export const ASSESSMENT_MAX_WORK_MATERIALS = 3;

const isBlank = (value: string | undefined | null): boolean =>
  value === undefined || value === null || value.trim() === "";

const push = (
  into: AssessmentMaterial[],
  kind: AssessmentMaterialKind,
  ref: string,
  text: string | undefined | null,
): void => {
  if (isBlank(text)) return;
  into.push({ kind, ref, text: (text as string).trim().slice(0, ASSESSMENT_MATERIAL_MAX_LENGTH) });
};

export interface BuildAssessmentMaterialsInput {
  posting: JobPosting;
  profile: CandidateProfile;
  frame: JobFrame;
  /** The run locale — the language a declared skill tier and language rung are named in. */
  locale: SupportedLocale;
}

export interface AssessmentMaterials {
  materials: AssessmentMaterial[];
  gaps: AssessmentGapKind[];
}

const formatSalaryRows = (rows: JobFrame["salaryRows"]): string =>
  rows.map((row) => `${row.currency} ${row.min}`).join(", ");

const formatBaseSalary = (baseSalary: JobPosting["baseSalary"]): string | undefined => {
  if (baseSalary === undefined) return undefined;
  const { currency, min, max, unit } = baseSalary;
  if (min === undefined && max === undefined) return undefined;
  return `${currency} ${min ?? "?"}–${max ?? "?"} / ${unit}`;
};

const joinNonBlank = (parts: ReadonlyArray<string | undefined>): string =>
  parts.filter((part): part is string => !isBlank(part)).join(" / ");

const formatWorkEntry = (entry: WorkEntry): string =>
  joinNonBlank([
    entry.position,
    entry.name,
    entry.department,
    entry.employmentType,
    entry.startDate,
    entry.endDate,
    entry.summary,
  ]);

/**
 * Per-entry projections of the language / education / certificate sections — the subfields the requirement
 * mirror needs (a posting's language/education/certification axes), nothing more. Dates stay raw isoDate
 * values and `employmentType` stays a raw enum value (deterministic, locale-free). Shared with
 * `summarizeProfileForDraft` (`@matchwire/agent`) so one entry reads the same
 * everywhere.
 *
 * A language is the one entry written in words rather than codes: `language name: level`,
 * both in the given locale — the language's name from the ONE table the profile editor's options read
 * (`language-names.ts`) and the rung's name from the ONE ladder those options read (`language-fluency.ts`)
 * — so the words a company reads in the fit report, and the ones the person reads in their own draft, are
 * the words the candidate saw in the editor. `英語: ビジネス会話` in Japanese means `English: Business`.
 * A language declared without a rung is its name alone. The stored code is never written: the
 * candidate never saw it.
 */
export const formatLanguageEntry = (entry: LanguageSkill, locale: string): string => {
  // One tier per entry: the common ladder's `fluency` (ADR-0174).
  const tier = resolveLanguageTier(entry);
  const name = languageName(entry.language, locale);
  return tier === undefined ? name : `${name}: ${languageFluencyLabel(tier, locale)}`;
};
export const formatEducationEntry = (entry: EducationEntry): string =>
  joinNonBlank([entry.institution, entry.area, entry.studyType, entry.startDate, entry.endDate]);
export const formatCertificateEntry = (entry: Certificate): string =>
  joinNonBlank([entry.name, entry.issuer, entry.date]);
export const formatProjectEntry = (entry: Project): string =>
  joinNonBlank([
    entry.name,
    entry.description,
    entry.roles?.join(", "),
    entry.entity,
    entry.type,
    entry.startDate,
    entry.endDate,
    entry.highlights?.join(", "),
    entry.keywords?.join(", "),
  ]);
export const formatAwardEntry = (entry: Award): string =>
  joinNonBlank([entry.title, entry.awarder, entry.date, entry.summary]);
export const formatPublicationEntry = (entry: Publication): string =>
  joinNonBlank([entry.name, entry.publisher, entry.releaseDate, entry.summary]);
export const formatVolunteerEntry = (entry: VolunteerEntry): string =>
  joinNonBlank([
    entry.position,
    entry.organization,
    entry.startDate,
    entry.endDate,
    entry.summary,
    entry.highlights?.join(", "),
  ]);

/**
 * The deterministic between-entry separator of the aggregated section projections — shared with the
 * draft-side summary lines so the two renderings of one entry list can never drift apart.
 */
export const PROFILE_ENTRY_SEPARATOR = "; ";

/**
 * What the profile projection reads: the canonical document, or the
 * `basics`-omitted anonymous arm an organization without a `full` grant is
 * served (ADR-0200) — the fit judgment's materials are built from whichever
 * the consent fold answered.
 */
export type ProfileMaterialSource = CandidateProfile | AnonymousCandidateProfile;

/** The work entries the projection reads — ONE definition for materials and gaps alike. */
const projectedWork = (profile: ProfileMaterialSource): WorkEntry[] => profile.work ?? [];

/** The skills with a non-blank name — ONE definition for materials and gaps alike. */
const projectedSkills = (profile: Pick<ProfileMaterialSource, "skills">) =>
  (profile.skills ?? []).filter((skill) => !isBlank(skill.name));

/** The non-blank skill names — the gap faces read these; the materials read {@link formatSkillEntry}. */
const projectedSkillNames = (profile: Pick<ProfileMaterialSource, "skills">): string[] =>
  projectedSkills(profile).map((skill) => skill.name);

/**
 * One skill as the materials write it: `skill name: level` when the candidate declared a proficiency,
 * the bare name otherwise. The tier name comes from the ONE ladder the profile editor's options read
 * (`skill-proficiency.ts`), in the run locale — so the label a company reads in the fit report is the label
 * the candidate picked. The stored mw7 digit is never written: the candidate never saw it.
 */
export const formatSkillEntry = (
  skill: { name: string; proficiency?: { level: number } | undefined },
  locale: SupportedLocale,
): string =>
  skill.proficiency === undefined
    ? skill.name
    : `${skill.name}: ${skillProficiencyTierLabel(skill.proficiency.level, locale)}`;

/**
 * The profile-only projection — the `profile:*` refs shared by the candidate
 * assessment and the employer-side fit judgment, extracted so one
 * `profile:work[0]` means one thing everywhere. Deterministic and total;
 * blank fields never become a material. The two `basics`-sourced refs
 * (`profile:headline`, `profile:summary`) exist only when the document
 * carries a `basics` seat — the anonymous arm has none, so nothing the fold
 * withheld can become a sentence; every other ref keeps its order.
 * The `locale` names a declared skill tier ({@link formatSkillEntry}) and a
 * declared language rung ({@link formatLanguageEntry}) and nothing else —
 * every other line is locale-free, so a profile with no tier and no language
 * projects the same bytes in every locale.
 */
export function buildProfileMaterials(
  profile: ProfileMaterialSource,
  locale: SupportedLocale,
): AssessmentMaterial[] {
  const materials: AssessmentMaterial[] = [];
  if ("basics" in profile) {
    push(materials, "profile", "profile:headline", profile.basics.label);
    push(materials, "profile", "profile:summary", profile.basics.summary);
  }
  const work = projectedWork(profile);
  for (const [index, entry] of work.slice(0, ASSESSMENT_MAX_WORK_MATERIALS).entries()) {
    push(materials, "profile", `profile:work[${index}]`, formatWorkEntry(entry));
  }
  push(
    materials,
    "profile",
    "profile:skills",
    projectedSkills(profile)
      .map((skill) => formatSkillEntry(skill, locale))
      .join(", "),
  );
  // Languages / education / certificates ride as ONE aggregated material each (the `profile:skills`
  // precedent): the ref space and the seating set stay bounded, and the per-material ceiling truncates an
  // oversized aggregate.
  push(
    materials,
    "profile",
    "profile:languages",
    (profile.languages ?? [])
      .map((entry) => formatLanguageEntry(entry, locale))
      .join(PROFILE_ENTRY_SEPARATOR),
  );
  push(
    materials,
    "profile",
    "profile:education",
    (profile.education ?? []).map(formatEducationEntry).join(PROFILE_ENTRY_SEPARATOR),
  );
  push(
    materials,
    "profile",
    "profile:certificates",
    (profile.certificates ?? []).map(formatCertificateEntry).join(PROFILE_ENTRY_SEPARATOR),
  );
  // Accomplishment sections are aggregated like education and certificates:
  // one bounded ref per section keeps the prompt and citation namespace
  // stable while making early-career evidence available to both candidate and
  // employer assessments. A bare external profile URL is deliberately not a
  // material; every entry below carries an authored claim of its own.
  push(
    materials,
    "profile",
    "profile:projects",
    (profile.projects ?? []).map(formatProjectEntry).join(PROFILE_ENTRY_SEPARATOR),
  );
  push(
    materials,
    "profile",
    "profile:awards",
    (profile.awards ?? []).map(formatAwardEntry).join(PROFILE_ENTRY_SEPARATOR),
  );
  push(
    materials,
    "profile",
    "profile:publications",
    (profile.publications ?? []).map(formatPublicationEntry).join(PROFILE_ENTRY_SEPARATOR),
  );
  push(
    materials,
    "profile",
    "profile:volunteer",
    (profile.volunteer ?? []).map(formatVolunteerEntry).join(PROFILE_ENTRY_SEPARATOR),
  );
  return materials;
}

// Use `candidateProfileMatchReadiness` for matching eligibility. A profile can contain
// useful assessment material without any work or education.

/**
 * Keep material order and gaps stable for identical inputs because the digest determines
 * whether to repeat an assessment. Leave a blank field out of the materials.
 */
export function buildAssessmentMaterials(
  input: BuildAssessmentMaterialsInput,
): AssessmentMaterials {
  const { posting, profile, frame, locale } = input;
  const materials: AssessmentMaterial[] = [];

  push(materials, "posting", "posting:title", posting.title);
  push(materials, "posting", "posting:org", posting.hiringOrganization.name);
  push(materials, "posting", "posting:excerpt", posting.description);
  push(materials, "posting", "posting:location", posting.jobLocation);
  push(materials, "posting", "posting:remote", posting.remote);
  push(materials, "posting", "posting:salary", formatBaseSalary(posting.baseSalary));

  materials.push(...buildProfileMaterials(profile, locale));

  if (frame.occupations.length > 0) {
    push(materials, "frame", "frame:occupations", frame.occupations.join(", "));
  }
  if (frame.locations.length > 0) {
    push(materials, "frame", "frame:locations", frame.locations.join(", "));
  }
  if (frame.salaryRows.length > 0) {
    push(materials, "frame", "frame:salary", formatSalaryRows(frame.salaryRows));
  }

  return { materials, gaps: emptyAssessmentGaps(profile, frame) };
}

/**
 * THE emptiness rule of the eight material slots, in vocabulary order — the one fold both the assessment's
 * `gaps` and {@link emptyAskableSections} read, over the SAME projections the materials are built from (a
 * drift between the two would let a gap claim contradict the refs). The suggestion engine serves only
 * `SUGGESTED_ASSESSMENT_GAP_KINDS` of them as posting-sourced facts, the rest is the model's material alone.
 */
export function emptyAssessmentGaps(
  profile: CandidateProfile,
  frame: Pick<JobFrame, "salaryRows" | "locations">,
): AssessmentGapKind[] {
  const gaps: AssessmentGapKind[] = [];
  if (projectedWork(profile).length === 0) gaps.push("work_history");
  if (projectedSkillNames(profile).length === 0) gaps.push("skills");
  if (frame.salaryRows.length === 0) gaps.push("salary_desire");
  if (frame.locations.length === 0) gaps.push("locations");
  if (isBlank(profile.basics.summary)) gaps.push("summary");
  if ((profile.languages ?? []).length === 0) gaps.push("languages");
  if ((profile.education ?? []).length === 0) gaps.push("education");
  if ((profile.certificates ?? []).length === 0) gaps.push("certificates");
  return gaps;
}

/**
 * The profile sections that are EMPTY right now, out of the eight a company's chat question may point at
 * (`UNANSWERED_QUESTION_SECTION_IDS`), in vocabulary order. Decided mechanically by {@link emptyAssessmentGaps}
 * against the person's own frame — never by a model: "nothing is written under this section" is a statement
 * the person is shown as a fact, so it must be true by construction.
 */
export function emptyAskableSections(profile: CandidateProfile): UnansweredQuestionSectionId[] {
  return emptyAssessmentGaps(profile, frameFromProfile(profile)).map(
    (gap) => ASSESSMENT_GAP_SECTIONS[gap],
  );
}
