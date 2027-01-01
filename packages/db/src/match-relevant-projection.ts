import {
  type CandidateProfile,
  type JobPosting,
  jobLocationsOf,
  type OccupationRef,
} from "@matchwire/schema";

/**
 * Scoped, deterministic projections of "matching-relevant content" — the
 * write-time change detectors behind the `requirements_unmet` decline lapse
 * (ADR-0137). A decline for that reason lapses exactly when either side's
 * projection changes: the person's career/skills/stated preferences, or the
 * job's requirements/offered terms.
 *
 * The scope is the MIRROR of the requirement axes: each field included here
 * on one side has a counterpart the matching judgment reads on the other
 * (work/education/skills/languages/certificates ↔ experience/education/
 * skill/language/certification requirements; desiredLocations ↔
 * jobLocations; desired salary/occupations/office frequency/availability ↔
 * offered salary/labor conditions/remote/office frequency; desired
 * employment types ↔ employment type). availability's reader is the
 * `disclosedIntent` card (openToWork-gated, `@matchwire/schema` interest.ts) —
 * an intent field never rides the LLM material projection (ADR-0117), but the
 * mirror claim holds through that human-visible reader; desired employment
 * types hold it the same way, through the openToWork-gated work preferences
 * bundle in the candidate room (the job side's `employmentType` renders on
 * the posting surfaces). Identity and prose stay OUT
 * (basics, title, description, hiringOrganization): a cosmetic edit must not
 * re-admit a declined pair, or "the reason lapsed" becomes a lie — and a
 * version-number pin would lie in exactly that way (rejected in ADR-0137).
 *
 * Pure functions over the canonical documents (the `assessment-digest.ts`
 * doctrine: anything read but not projected can go stale silently — here
 * inverted: anything projected but not matching-relevant lapses too eagerly).
 * `JSON.stringify` over an explicit key list is deterministic: the documents
 * are schema-parsed at every write choke, so key order inside entries is the
 * schema's, and absent fields serialize as `null` placeholders in the fixed
 * frame below.
 */

function canonical(frame: Record<string, unknown>): string {
  return JSON.stringify(frame, (_key, value: unknown) => value ?? null);
}

/**
 * Occupation references by NUMBER only. The stored `name` is display
 * material (ADR-0237: matching reads the number, the four display names are
 * for the screen), and a page fills it in the viewer's language before an
 * editor round-trips it — so a name that changed language, or that the
 * 05:00 JST tidy rewrote, is not a change in matching-relevant content and
 * must not lapse a decline.
 */
function occupationNumbers(refs: readonly OccupationRef[] | undefined): string[] | undefined {
  return refs?.map((ref) => ref.id);
}

/** The person side: experience, qualifications, skills and preferences — the axes a job's requirements and terms are judged against. */
export function personMatchProjection(resume: CandidateProfile): string {
  return canonical({
    work: resume.work,
    education: resume.education,
    skills: resume.skills,
    languages: resume.languages,
    certificates: resume.certificates,
    desiredSalaries: resume.desiredSalaries,
    availability: resume.availability,
    desiredLocations: resume.desiredLocations,
    // In a saved profile, both an empty list and an omitted list mean no restriction.
    desiredOccupations: resume.desiredOccupations?.length
      ? occupationNumbers(resume.desiredOccupations)
      : null,
    desiredOfficeFrequency: resume.desiredOfficeFrequency,
    desiredEmploymentTypes: resume.desiredEmploymentTypes,
  });
}

/** The job side: requirements and offered terms — everything except identity prose (title/description/hiringOrganization). */
export function jobMatchProjection(posting: JobPosting): string {
  return canonical({
    occupations: occupationNumbers(posting.occupations),
    employmentType: posting.employmentType,
    // The read-through list, not the raw pair: a single-value save and its
    // canonicalized one-entry list are the SAME matching-relevant content, so
    // the read-through difference alone must not lapse declines.
    jobLocations: jobLocationsOf(posting),
    remote: posting.remote,
    officeFrequency: posting.officeFrequency,
    applicantLocation: posting.applicantLocation,
    visaSponsorship: posting.visaSponsorship,
    relocationSupport: posting.relocationSupport,
    languageRequirements: posting.languageRequirements,
    experienceRequirement: posting.experienceRequirement,
    educationRequirement: posting.educationRequirement,
    certificationRequirements: posting.certificationRequirements,
    baseSalary: posting.baseSalary,
    skills: posting.skills,
    skillRequirements: posting.skillRequirements,
    laborConditions: posting.laborConditions,
  });
}
