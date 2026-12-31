import { z } from "zod";
import { writtenBy } from "./text-author";

/**
 * Canonical contract versioning (ADR-0065).
 *
 * Every canonical document embeds a SemVer `schemaVersion` locked to its
 * contract's major; within a major, evolution is additive-only (Parallel
 * Change): a minor bump may only add optional fields. A major bump renames or
 * tightens: the old major's committed snapshot freezes byte-for-byte (still
 * served at its `$id`) and the new major renders fresh. Committed JSON Schema
 * snapshots under `contracts/` guard both rules (see `contracts.test.ts`).
 */

/** Root URI namespace for matchwire contract identifiers (locked, ADR-0065). */
export const MATCHWIRE_SCHEMA_URI_BASE = "https://matchwire.dev/schema";

/**
 * `$id` of the canonical candidate profile contract, `<contract>/<major>`.
 * Major 2 (2026-08-05) removed `basics.email`; major 3 (2026-09-06) removed
 * the retired keys `desiredSalary`, `languages[].cefr` / `jlpt` and the
 * side-job `mobility` values; major 4 (2026-09-20) replaced the two-state
 * occupation entry with the `{ id, name? }` reference to an occupation row
 * (ADR-0237); v1, v2 and v3 stay served frozen.
 */
export const CANDIDATE_PROFILE_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/candidate-profile/4`;

/**
 * `$id` of the canonical job posting contract, `<contract>/<major>`. Major 2
 * (2026-09-12) narrowed the per-entry occupation provenance to `"manual"`
 * alone; major 3 (2026-09-20) replaced the two-state occupation entry and
 * its provenance with the `{ id, name? }` reference to an occupation row
 * (ADR-0237); v1 and v2 stay served frozen.
 */
export const JOB_POSTING_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/job-posting/3`;

/**
 * `$id` of the canonical company profile contract, `<contract>/<major>`. Major 2
 * (2026-09-27) dropped the fact row's `source` (D-156); v1 stays
 * served frozen.
 */
export const COMPANY_PROFILE_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/company-profile/2`;

/**
 * `$id` of the canonical employment contract, `<contract>/<major>`. Major 3
 * (2026-12-27) dropped `organizationId` and `requisitionId`; v1 and v2 stay
 * served frozen.
 */
export const EMPLOYMENT_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/employment/3`;

/**
 * `$id` of the pseudonymous (anonymous-level) candidate profile projection,
 * `<contract>/<major>`. No companion `*_VERSION` constant: the projection is
 * never written fresh — it preserves the source document's `schemaVersion`.
 * Its major follows the candidate profile's (v4 since 2026-09-20, the
 * occupation reference).
 */
export const ANONYMOUS_CANDIDATE_PROFILE_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/anonymous-candidate-profile/4`;

/**
 * `$id` of the match proposal contract, `<contract>/<major>`. No
 * companion `*_VERSION` constant: a proposal is computed on demand and never
 * stored, so it carries no `schemaVersion` of its own. Its major follows the
 * embedded documents' — the candidate profile and the job posting (v5 since
 * 2026-09-20, when both moved to the occupation reference).
 */
export const MATCH_PROPOSAL_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/match-proposal/5`;

/**
 * `$id` of the match degradation notice, `<contract>/<major>`. Like
 * the proposal it is computed on demand and never stored, so no companion
 * `*_VERSION` constant exists.
 */
export const MATCH_DEGRADATION_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/match-degradation/1`;

/**
 * `$id` of the notification event contract, `<contract>/<major>`. Major 5:
 * two kinds that nothing sent left the kind vocabulary; majors 1 to 4 stay
 * frozen, served snapshots (`contracts/notification-event.v<major>.schema.json`).
 */
export const NOTIFICATION_EVENT_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/notification-event/5`;

/**
 * `$id` of the open-thread input contract, `<contract>/<major>`. Major 2:
 * the organization-vocabulary wire rename; major 1 stays a frozen, served
 * snapshot (`contracts/open-thread-input.v1.schema.json`).
 */
export const OPEN_THREAD_INPUT_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/open-thread-input/2`;

/**
 * `$id` of the post-message input contract, `<contract>/<major>`. Major 2
 * removed the message kind; major 1 stays a frozen, served snapshot
 * (`contracts/post-message-input.v1.schema.json`).
 */
export const POST_MESSAGE_INPUT_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/post-message-input/2`;

/**
 * Query parameters are never stored as documents, so the schema ID carries the major
 * version without a separate version field.
 */
export const JOB_SEARCH_FACETS_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/job-search-facets/1`;

/**
 * `$id` of the job-search hit contract, `<contract>/<major>`. No
 * companion `*_VERSION` constant: a hit is computed on demand and never
 * stored, so it carries no `schemaVersion` of its own. Its major follows the
 * embedded job posting's (v3 since 2026-09-20, the occupation reference).
 */
export const JOB_SEARCH_HIT_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/job-search-hit/3`;

/**
 * Keep the existing URI for clients. Version 2 uses per-currency salaries. The previous
 * contract remains available unchanged.
 */
export const CANDIDATE_SEARCH_FACETS_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/candidate-search-facets/2`;

/**
 * `$id` of the talent-pool entry contract, `<contract>/<major>`. Major 2
 * (2026-09-05) dropped the rule-presence boolean; v1 stays served frozen.
 * No companion `*_VERSION` constant: an entry is computed on demand and
 * never stored, so it carries no `schemaVersion` of its own.
 */
export const TALENT_POOL_ENTRY_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/talent-pool-entry/2`;

/**
 * `$id` of the talent-pool member-entry contract, `<contract>/<major>`.
 * Major 2 (2026-09-05) narrowed the provenance enum to `manual`; major 3
 * (2026-09-06) replaced the card's legacy single desired-salary range with
 * the resolved per-currency `desiredSalaries` rows; v1 and v2 stay served
 * frozen. No companion `*_VERSION` constant: an entry is computed on demand
 * and never stored, so it carries no `schemaVersion` of its own.
 */
export const TALENT_POOL_MEMBER_ENTRY_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/talent-pool-member-entry/3`;

/**
 * `$id` of the candidate-evaluation working-state contract,
 * `<contract>/<major>`. No companion `*_VERSION` constant: the state is a
 * projection of the mutable row, never stored as a document of its own.
 */
export const CANDIDATE_EVALUATION_SCHEMA_ID = `${MATCHWIRE_SCHEMA_URI_BASE}/candidate-evaluation/1`;

/**
 * The version new canonical candidate profiles are written with.
 *
 * 1.1.0: adds optional education / certificates / awards / basics.url /
 * basics.profiles / work.department / work.team.
 * 1.2.0: adds optional sideJobDesire / openToWork / availability (the intent
 * expression fields) and grows the mobility enum to five levels.
 * 1.3.0: salary unit enum YEAR/MONTH/HOUR (default YEAR preserved).
 * 1.4.0: adds optional work-entry employmentType / workplaceType / location
 * (ISO 3166-2) / sideJob. The employment-type and workplace-type vocabularies
 * are the job side's own schema objects (employmentTypeSchema /
 * remoteWorkSchema, relocated to candidate.ts; package API unchanged).
 * 1.5.0: adds optional basics.location (current location): countryCode (ISO
 * 3166-1 alpha-2) and/or region (ISO 3166-2), reusing the shared code schemas.
 * At least one key is required; the region prefix must match countryCode when
 * both are present. Projects to the STANDARD JSON Resume basics.location slot
 * (not x_matchwire). basics.phone is deliberately NOT adopted (to minimize personal data, see
 * candidateBasicsSchema JSDoc).
 * 1.6.0: adds optional certificate expiresAt (same ISO 8601 optional-month/day
 * pattern as date; no date↔expiresAt ordering refinement because
 * partial-precision dates make ordering ambiguous, matching work
 * startDate/endDate) / credentialId (trimmed non-empty, self-reported display
 * data — never a verification lookup key; ADR-0096 stays JSON-Pointer-based).
 * Both ride the certificate entry's x_matchwire on JSON Resume export because
 * the standard certificates entry has neither field.
 * 1.7.0: adds optional publications / projects / volunteer / interests
 * sections — JSON Resume-compatible shapes with per-entry provenance — plus
 * optional work.url / education.url. All four sections and both URLs project
 * to STANDARD JSON Resume slots (per-entry x_matchwire carries provenance
 * only). basics.image / meta / work.description / free-text work.location stay
 * deliberately unadopted (image is a protected-attribute proxy, ADR-0093
 * posture — see candidateBasicsSchema JSDoc and the boundary docstring).
 * 1.8.0: adds optional desiredOccupations (ADR-0102) — canonical (ESCO
 * occupation URI + label) / verbatim (as-typed text) variants, unique, ≤20
 * (engineering validation ceiling, never UI copy); an empty array means "not
 * limiting by occupation", the same as absent. Rides x_matchwire on JSON
 * Resume export; codes are predicate-only, while ranking stays content-RRF
 * (ADR-0072/0104).
 * 1.9.0: widens desiredLocations from region-only (ISO 3166-2) to the
 * country-or-region union locationPreferenceSchema. A whole country ("US")
 * and a region ("JP-13") may coexist. Additive: every existing document stays
 * valid; codes relocate to location.ts (package import surface unchanged).
 * 1.10.0: adds optional desiredOfficeFrequency — a contiguous range on the
 * six-level OFFICE_FREQUENCY_LEVELS scale, inclusive at both ends with min <=
 * max; absent means no preference. Rides x_matchwire on JSON Resume export;
 * officeFrequencyMatchesRemote is predicate/evidence-table only, while
 * ranking stays content-RRF (ADR-0072/0104).
 * 1.11.0: adds optional desiredSalaries — per-currency annual lower-bound rows
 * `{ currency, min, max?, unit: "YEAR" }`, one row per currency. An empty array
 * means "no salary condition" and never falls back to deprecated
 * desiredSalary; readers use resolveDesiredSalaryRows. Matching is strict
 * against the posting's own currency; currency conversion is not a concept.
 * Rides x_matchwire on JSON Resume export and remains predicate-only, while
 * ranking stays content-RRF (ADR-0072/0104).
 * 1.12.0: retires "open_to_info" from the mobility vocabulary — the ordered
 * job-change-intent scale shrinks to four levels (not_looking < open_to_move <
 * actively_looking < ready_to_move). Stored rows migrate onto "not_looking"
 * (behavior-identical: both derive openToWork false) and the write choke
 * normalizes a residual legacy value the same way (normalizeMobility). A
 * deliberate pre-launch exception to the additive-only minor rule,
 * adjudicated in ADR-0084 (revised); the rule itself stands.
 * 2.0.0: removes `basics.email`. Authentication owns the verified contact
 * email as the sole source of truth; it is no longer stored or disclosed as
 * candidate-profile data and is projected only for an authorized self-export.
 * The retired major-1 snapshot remains frozen and served at its original URI.
 * 2.1.0: makes basics.name optional while preserving trimmed-non-empty when
 * present. Existing documents remain valid; newly created self-serve profiles
 * may omit the field until the candidate enters a name. This is a deliberate
 * pre-launch exception to the additive-only minor rule, adjudicated in
 * ADR-0065; the post-launch major-bump rule stands.
 * 2.2.0: closes languages[].language onto the coded vocabulary (ISO 639-1 +
 * the yue/nan allowlist, languageCodeSchema membership) and grows fluency to
 * the ordered 5-tier common ladder (basic < daily < business < fluent <
 * native). cefr/jlpt deprecate: stored values keep reading back (projected
 * onto the ladder), the write choke folds them into fluency (normalizeLanguages),
 * stored rows migrate the same way, and the removal landed with 3.0.0. A
 * deliberate pre-launch exception to the additive-only minor rule,
 * adjudicated in ADR-0174; the rule itself stands.
 * 2.3.0: adds optional education[].level — the structured education level on
 * the shared ordered ladder (high_school < associate < bachelor < master <
 * doctorate), the job-side EDUCATION_LEVELS ladder without "none".
 * studyType stays the raw verbatim wording (an open vocabulary, ADR-0176);
 * the write choke derives level whenever the wording maps
 * (normalizeEducation) and preserves an explicit level otherwise. Rides the
 * entry's x_matchwire on JSON Resume export. Additive minor.
 * 2.4.0: adds optional desiredEmploymentTypes — a unique multi-select over the
 * shared employment-type vocabulary (the mirror of
 * JobPosting.employmentType): the forms the person accepts when moving to a
 * new primary job. Mobility-dependent (not used for matching while mobility
 * is "not_looking"; the value is retained), orthogonal to the binary
 * sideJobDesire, and an empty array means "not limiting by employment type"
 * (the desiredLocations posture, same as absent). Rides x_matchwire on JSON
 * Resume export. Additive minor.
 * 2.5.0: adds optional work[].current / education[].current — the explicit
 * "ongoing" declaration. The WRITE boundary requires a dated entry
 * to carry exactly one of endDate / current: true, so "not entered" and
 * "ongoing" stop sharing the start-only stored shape; the read contract is
 * unchanged and stored start-only documents keep reading back, self-healing
 * to current: true at the write chokes (normalizePeriods) instead of via a
 * data migration. Rides the entry's x_matchwire on JSON Resume export (no
 * standard field). Additive minor.
 * 2.6.0: retires "ready_to_move" from the mobility vocabulary — the ordered
 * job-change-intent scale is the product canon's three levels (not_looking <
 * open_to_move < actively_looking). Stored rows migrate onto
 * "actively_looking" (drizzle 0205) and the write choke normalizes a residual
 * legacy value the same way (normalizeMobility); both sides disclose, so
 * disclosure, the agent's activity and the report state are unchanged. The
 * append-only signal history keeps its old rows, which the outward fold still
 * reads as disclosing. A deliberate pre-launch exception to the additive-only
 * minor rule, adjudicated in ADR-0084 (revised) exactly as 1.12.0 was; the
 * rule itself stands.
 * 3.0.0: removes the retired keys — `desiredSalary` (the single legacy range;
 * `desiredSalaries` rows are the one spelling), `languages[].cefr` / `jlpt`
 * (frameworks left the level axis, ADR-0174; `fluency` is the one level),
 * and the side-job values of `mobility`, whose type narrows to the three
 * MOBILITY_LEVELS (side-job interest lives on `sideJobDesire`, ADR-0084).
 * One idempotent migration folds every stored `persons.resume` onto the
 * successor keys with the retired read-through rules (legacy YEAR verbatim,
 * MONTH ×12, HOUR and min-less values yield no row; cefr/jlpt to the
 * highest projected rung; side-job mobility to sideJobDesire with openToWork
 * false) and stamps `3.0.0`; `profile_versions` history is untouched. The
 * write chokes keep folding a residual legacy value (normalizeMobility,
 * normalizeLanguages), and JSON Resume is the one external old-major carrier:
 * its boundary upcasts v1/v2 documents onto these rules. The retired major-2
 * snapshots stay frozen and served at their original URIs.
 * 4.0.0: `desiredOccupations[]` becomes the `{ id, name? }` reference to an
 * occupation row (ADR-0237) — the two-state canonical/verbatim entry is gone,
 * so the shape change is a major. One idempotent migration folds every
 * stored `persons.resume` (a verbatim word becomes a row; a URI resolves to
 * its row) and stamps `4.0.0`; `profile_versions` history is untouched. The
 * retired major-3 snapshots stay frozen and served at their original URIs.
 */
export const CANDIDATE_PROFILE_VERSION = "4.0.0";

/**
 * The version new canonical job postings are written with.
 *
 * 1.1.0: adds the optional `laborConditions` group (working conditions that
 * must be disclosed under Employment Security Act Article 5-3 and Enforcement
 * Regulations Article 4-2, including the April 2024 amendments).
 * 1.2.0: salary unit enum YEAR/MONTH/HOUR (default YEAR preserved).
 * 1.3.0: adds optional remote / applicantLocation, projected to schema.org
 * jobLocationType / applicantLocationRequirements.
 * 1.4.0: adds optional visaSponsorship / relocationSupport, projected only as
 * additionalProperty under locked matchwire URIs because schema.org has no
 * standard property for either.
 * 1.5.0: adds optional languageRequirements, a per-language minimum on the
 * ordered LANGUAGE_LEVELS ladder. Projects only as additionalProperty under a
 * locked matchwire URI; schema.org qualifications is prose, not a structured
 * language-requirement property.
 * 1.6.0: adds optional experienceRequirement / educationRequirement (ordered
 * EDUCATION_LEVELS) / certificationRequirements. Experience and education
 * project to standard schema.org bodies plus a lossless additionalProperty
 * carry; certifications are additionalProperty-only because schema.org has no
 * structured certification property and qualifications remains unwritten
 * prose.
 * 1.7.0: adds optional skillRequirements: raw verbatim skill ×
 * required/preferred necessity × optional mw7 minProficiency reusing the
 * candidate-side scale. It is additive beside the untouched flat `skills`
 * list and projects only as additionalProperty under a locked matchwire URI;
 * schema.org skills is a bare string list with no necessity/level vocabulary.
 * 1.8.0: adds optional occupations (ADR-0102), using the same canonical /
 * verbatim variants as the candidate side plus per-entry provenance ("manual"
 * default; a second value was reserved for an inference writer and retired
 * at 2.0.0). Unique, nonempty,
 * ≤3 (engineering validation ceiling, never UI copy); absent means
 * unclassified. It is parallel to, and never replaces, raw `title`; codes are
 * predicate-only while ranking stays content-RRF (ADR-0072/0104).
 * 1.9.0: adds optional officeFrequency, the posting's actual range on the
 * shared ordered six-level scale, inclusive at both ends with min <= max;
 * absent means undisclosed. It remains parallel to the three-value `remote`
 * classification. Writers mirror ranges into `remote` via
 * officeFrequencyRangeToRemote instead of replacing the legacy value, so
 * every existing reader keeps working.
 * 1.10.0: adds optional materialRequirements, the posting's submission-
 * material declarations: closed kind vocabulary (JOB_MATERIAL_KINDS, open
 * via "other" + mandatory detail), a stage enum constructed from the
 * material-milestone vocabulary plus "application", and a required/optional
 * necessity distinct from the skill required/preferred axis. Entries are
 * unique by (kind, detail); absent means undisclosed. Declaration only —
 * request generation and application gating are later, separate consumers.
 * 1.11.0: adds optional sideJobAcceptance — whether the engagement can run
 * alongside the person's primary job (available + optional detail, the
 * visaSponsorship/relocationSupport badge-plus-prose pattern; absent =
 * undisclosed, false = disclosed no). Orthogonal to employmentType, the same
 * ruling as the candidate work entry's sideJob flag. A declaration, never a
 * publish gate (ADR-0165).
 * 1.12.0: adds optional jobLocations — the work locations as a mixed
 * country/region list (the candidate desiredLocations union), unique,
 * insertion-order-preserving, nonempty; absent = undisclosed. The single
 * jobLocation deprecates in place: stored values keep reading back, readers
 * read the list through jobLocationsOf, the write choke canonicalizes the
 * pair (canonicalizeJobLocations — the list is the truth; the single field
 * stays a mirror only when the list is exactly one region entry), and
 * removal rides the next major. Additive minor.
 * 1.13.0: adds optional contact — the employer's published point of contact
 * for the posting: phone in customary domestic notation (character class
 * only, never normalized or verified), email, and a one-line note, with at
 * least one channel present. Posting content published as-is with no
 * disclosure mechanism (ADR-0216): never a publish item, never a matching,
 * decline-lapse or search input, and the candidate's engagement room mirrors
 * it beside the confirmed slot by reading the posting. Projects to the
 * standard schema.org applicationContact ContactPoint. Additive minor.
 * 1.14.0: adds optional hiringOrganization.address — the recruiting entity's
 * address as one line in customary domestic notation (trimmed, non-empty,
 * never normalized, verified or geocoded). Posting content beside the
 * contact, published as-is with no disclosure mechanism (ADR-0216): never a
 * market publish item, never a matching, decline-lapse or search input. It
 * is the address of the six items a recruiting entity discloses on an
 * internet posting (MHLW notice 001358742), which the external-publication
 * readiness judges at read time (ADR-0082) — no write choke enforces it.
 * Projects to the standard schema.org Organization.address Text. Additive
 * minor.
 * 2.0.0: narrows the per-entry occupation provenance to "manual" alone —
 * the job-occupation classification retired (product canon §4: matchwire's
 * LLM does not derive criteria from job prose), so the reserved
 * machine-inferred value has no writer and no stored carrier (migration
 * 0223 folded it out, 0224 stamps this major). An enum narrowing is a
 * breaking change under the additive-only minor rule, hence the major;
 * every other key is unchanged. The embedding contracts move with it
 * (job-search-hit v2, match-proposal v4).
 * 3.0.0: `occupations[]` becomes the `{ id, name? }` reference to an
 * occupation row (ADR-0237) — the two-state entry and its `provenance` are
 * gone, so the shape change is a major. One idempotent migration folds every
 * stored `jobs.posting` and stamps `3.0.0`; `job_versions` history is
 * untouched. The embedding contracts move with it (job-search-hit v3,
 * match-proposal v5).
 */
export const JOB_POSTING_VERSION = "3.0.0";

/**
 * The version new canonical company profiles are written with.
 * Holds intro / facts / links only — the organization's legal title stays on
 * the `organizations` row, never in this contract.
 * 2.0.0: the fact row lost its optional `source` (D-156). No v1
 * acceptance window: the one persisted carrier is `organization_profiles`,
 * rewritten by migration 0248 in the same series that moves the contract.
 */
export const COMPANY_PROFILE_VERSION = "2.0.0";

/**
 * The version new canonical employments are written with.
 * 3.0.0: `organizationId` and `requisitionId` dropped. No v2 acceptance
 * window: the document is built and parsed in one process.
 */
export const EMPLOYMENT_VERSION = "3.0.0";

/**
 * The version new notification events are written with.
 * 5.0.0: two kinds that nothing sent left the kind vocabulary (ADR-0172). No v4
 * acceptance window: the contract is an in-process boundary parse with no
 * persisted or external v4 carrier.
 */
export const NOTIFICATION_EVENT_VERSION = "5.0.0";

/**
 * The version new open-thread inputs are written with.
 * 2.0.0: the organization-vocabulary wire rename (the thread's organization
 * field). No v1 acceptance window: the contract is an in-process boundary
 * parse with no persisted or external v1 carrier.
 */
export const OPEN_THREAD_INPUT_VERSION = "2.0.0";

/**
 * The version new post-message inputs are written with.
 * 2.0.0: the message kind removed, because every message had the same one. No
 * v1 acceptance window: the contract is an in-process boundary parse with no
 * persisted or external v1 carrier.
 */
export const POST_MESSAGE_INPUT_VERSION = "2.0.0";

/**
 * Builds a `schemaVersion` gate locked to one major: accepts any
 * `<major>.x.y` SemVer core triple (no prerelease/build tags), rejects other
 * majors and non-SemVer strings. Each contract embeds the instance of its
 * own current major; the frozen old-major snapshots keep serving unchanged.
 */
function schemaVersionForMajor(major: number) {
  return writtenBy(
    "matchwire",
    z.string().regex(new RegExp(`^${major}\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$`)),
  ).describe(
    `Contract version as a SemVer core triple with major locked to ${major} (pattern "${major}.<minor>.<patch>", e.g. "${major}.0.0"). Minors are additive-only: they may only add optional fields. Other majors and non-SemVer strings are rejected.`,
  );
}

/** The major-1 `schemaVersion` gate. */
export const schemaVersionSchema = schemaVersionForMajor(1);

/** The major-2 `schemaVersion` gate (company profile, open-thread input, post-message input). */
export const schemaVersionV2Schema = schemaVersionForMajor(2);

/** The major-3 `schemaVersion` gate (job posting, employment). */
export const schemaVersionV3Schema = schemaVersionForMajor(3);

/** The major-4 `schemaVersion` gate (candidate profile). */
export const schemaVersionV4Schema = schemaVersionForMajor(4);

/** The major-5 `schemaVersion` gate (notification event). */
export const schemaVersionV5Schema = schemaVersionForMajor(5);
