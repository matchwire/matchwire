import { z } from "zod";
import { type CandidateProfile, candidateProfileSchema } from "./candidate";
import { LANGUAGE_FLUENCY_LEVELS } from "./language-catalog";
import { DESIRED_OCCUPATIONS_CEILING, occupationInputListSchema } from "./occupation";
import { desiredSalariesWriteSchema } from "./salary-rows";

/**
 * Profile section merge contract — the ONE section-merge vocabulary for the WHOLE CandidateProfile,
 * generalizing the conditions-only machinery. Every section writer (`update_candidate_profile`, MCP
 * `save_conditions`, the web `save-conditions` action) speaks this schema and the
 * `saveCandidateProfileSections` choke in `@matchwire/db` performs the ONE read→merge→re-parse→save loop.
 *
 * Semantics, extended uniformly to every top-level key:
 * - an ABSENT key keeps the stored section untouched (never "cleared by omission");
 * - an ARRAY section replaces wholesale when present; `[]` clears it (the explicit-deletion path — arrays are never nullable),
 *   except `desiredEmploymentTypes` and `desiredLocations`, whose document contracts are
 *   non-empty — `[]` refuses and neither axis has a clear path;
 * - a SCALAR/OBJECT section accepts `null` to DELETE the stored key (back to unset),
 *   except `sideJobDesire` — once set there is no way back to unset (absent already reads as
 *   `"not_open"` everywhere, so a clear path would be a second spelling of that state);
 * - `schemaVersion` / `basics` are the document's required keys: they can be replaced or kept, never cleared;
 * - `openToWork` stays DERIVED from mobility in the write chokes: whatever is sent, `applyDerivedOpenToWork` decides the stored value.
 */

const doc = candidateProfileSchema.shape;

const ARRAY_SEMANTICS = "Replaces all entries. [] clears the list.";
const NULLABLE_SEMANTICS = "Replaces the value. Send null to clear.";

/**
 * The web app selects a translation by exact message. The save operation must check the
 * stored name because a profile can legitimately start without one.
 */
export const BASICS_NAME_REQUIRED_MESSAGE =
  "a basics write cannot drop the stored name — the person already has one; send it back with the section";

/**
 * Each section is optional and objects and scalars also allow null. Keep validation
 * aligned with the document schema. The save operation checks whether a replacement would
 * erase a stored name because that requires the existing document.
 */
const sectionsShape = {
  schemaVersion: doc.schemaVersion.optional().describe(
    // The document's own sentence, built from the contract's major, so the next major changes both.
    `${doc.schemaVersion.description} Replace only. Cannot be cleared.`,
  ),
  basics: doc.basics
    .optional()
    .describe("Replaces all of basics. Keep the stored name. Cannot be cleared."),
  work: doc.work.describe(`Work history, one claim per employment. ${ARRAY_SEMANTICS}`),
  education: doc.education.describe(
    `Education history, one claim per enrollment. ${ARRAY_SEMANTICS}`,
  ),
  skills: doc.skills.describe(
    `Skill claims, one raw verbatim skill per element. ${ARRAY_SEMANTICS}`,
  ),
  languages: doc.languages.describe(
    `Language abilities; fluency is one of five levels (${LANGUAGE_FLUENCY_LEVELS.join(", ")}). CEFR grades and test ranks such as JLPT are refused. ${ARRAY_SEMANTICS}`,
  ),
  certificates: doc.certificates.describe(`Certification claims. ${ARRAY_SEMANTICS}`),
  awards: doc.awards.describe(`Award claims. ${ARRAY_SEMANTICS}`),
  publications: doc.publications.describe(
    `Publication claims (books, articles, papers, talks). ${ARRAY_SEMANTICS}`,
  ),
  projects: doc.projects.describe(
    `Project claims (OSS, side projects, notable engagements). ${ARRAY_SEMANTICS}`,
  ),
  volunteer: doc.volunteer.describe(
    `Volunteer-work claims, one per engagement. ${ARRAY_SEMANTICS}`,
  ),
  interests: doc.interests.describe(`Interest claims (topics and causes). ${ARRAY_SEMANTICS}`),
  // The WRITE variant, not the document schema's field: this sections
  // boundary is where new desired-salary values enter (every section writer
  // parses it — the DB choke included), so the step grid rides here while
  // the whole-document re-parse stays grid-free for stored rows.
  desiredSalaries: desiredSalariesWriteSchema
    .optional()
    .describe(
      `Annual salary minimums by currency. Use that currency's increment for both limits. ${ARRAY_SEMANTICS}`,
    ),
  currentSalary: doc.currentSalary
    .unwrap()
    .nullable()
    .optional()
    .describe(`Current annual salary. ${NULLABLE_SEMANTICS}`),
  mobility: doc.mobility
    .unwrap()
    .nullable()
    .optional()
    .describe(
      `Job search intention, from not_looking to actively_looking. Use sideJobDesire for side work. ${NULLABLE_SEMANTICS}`,
    ),
  sideJobDesire: doc.sideJobDesire
    .unwrap()
    .optional()
    .describe(
      "Replaces side-job interest. Unset means not_open. Once set, it cannot be cleared, even with null.",
    ),
  openToWork: doc.openToWork
    .unwrap()
    .nullable()
    .optional()
    .describe("Mobility determines openToWork and overrides any value here, including null."),
  availability: doc.availability
    .unwrap()
    .nullable()
    .optional()
    .describe(`Availability window. ${NULLABLE_SEMANTICS}`),
  desiredLocations: doc.desiredLocations.describe(
    "Replaces all locations. Send at least one ISO 3166-1 alpha-2 country or ISO 3166-2 region. Cannot be cleared. Removing locations also drops salary limits in currencies unique to them.",
  ),
  desiredOccupations: doc.desiredOccupations.describe(
    `Desired occupations by unique ID from an occupation search. Names supplied with IDs are ignored. ${ARRAY_SEMANTICS}`,
  ),
  desiredOfficeFrequency: doc.desiredOfficeFrequency
    .unwrap()
    .nullable()
    .optional()
    .describe(`Desired office frequency (the accepted range). ${NULLABLE_SEMANTICS}`),
  desiredEmploymentTypes: doc.desiredEmploymentTypes.describe(
    "Replaces all employment types. Send one or more distinct types, or all types for no restriction. Cannot be cleared.",
  ),
};

const SECTIONS_DESCRIPTION =
  "Send only changed sections. Omitted sections keep their stored values. Each section you send replaces the whole section. Unknown keys are rejected.";

export const candidateProfileSectionsSchema = z
  .strictObject(sectionsShape)
  .describe(SECTIONS_DESCRIPTION);

export type CandidateProfileSections = z.infer<typeof candidateProfileSectionsSchema>;

/**
 * The MCP `update_candidate_profile` input twin: the same keys, with
 * `desiredOccupations` taking the input element — `{ id, name? }` or a bare `{ name }` the handler resolves
 * into a row before the save choke (which keeps {@link candidateProfileSectionsSchema}). The key-set drift
 * guard in `candidate-sections.test.ts` covers this twin too.
 */
export const candidateProfileSectionsInputSchema = z
  .strictObject({
    ...sectionsShape,
    // The numbered branch is the document's own element (`name` optional);
    // this twin only ADDS the bare `{ name }` form.
    desiredOccupations: occupationInputListSchema(DESIRED_OCCUPATIONS_CEILING)
      .optional()
      .describe(
        `Desired occupations by unique ID from an occupation search. Names supplied with IDs are ignored. Send { name } alone for an occupation without an ID. ${ARRAY_SEMANTICS}`,
      ),
  })
  .describe(SECTIONS_DESCRIPTION);

/**
 * The pure whole-profile section merge: only PRESENT keys land,
 * `null` DELETES the key, everything else replaces wholesale. Returns a NEW
 * object (the input profile is never mutated) that the caller MUST re-parse
 * through `candidateProfileSchema` before saving — cross-field invariants
 * (per-currency salary uniqueness, occupation uniqueness) live there, not
 * here. The conditions surface's `conditionsFieldsSchema` is a structural subset of
 * these sections and merges through this function too, so the two surfaces
 * can never drift apart.
 */
export function mergeProfileSections(
  profile: CandidateProfile,
  sections: CandidateProfileSections,
): CandidateProfile {
  const merged: Record<string, unknown> = { ...profile };
  for (const [key, value] of Object.entries(sections)) {
    // An explicitly-undefined key behaves exactly like an absent one: keep.
    if (value === undefined) continue;
    if (value === null) {
      delete merged[key];
      continue;
    }
    merged[key] = value;
  }
  return merged as CandidateProfile;
}
