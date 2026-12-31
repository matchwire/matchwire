import type { SalaryRange } from "../candidate";
import { MATCHWIRE_PROPERTY_URI_BASE } from "../extension-namespace";
import {
  type CertificationRequirement,
  type EducationLevel,
  type EducationRequirement,
  type EmploymentType,
  type ExperienceRequirement,
  type JobContact,
  type JobPosting,
  jobLocationsOf,
  type LaborConditions,
  type LanguageRequirement,
  type RelocationSupport,
  type RemoteWork,
  type SkillRequirement,
  type VisaSponsorship,
} from "../job";

/**
 * schema.org JobPosting boundary projector — EXPORT ONLY.
 *
 * The canonical Zod `JobPosting` (ADR-0065) is the contract; this JSON-LD
 * document is a boundary projection for interop (schema.org vocabulary).
 * There is deliberately no `fromSchemaOrg`: no import surface exists yet
 * (research 03 defers JSON-LD ingestion / Google for Jobs), and a lenient
 * importer without a consumer is untested surface area — it arrives with a
 * real ingest surface.
 *
 * matchwire-only data rides under `additionalProperty` per the ADR-0065
 * locked convention: one `PropertyValue` per entry, `propertyID` inside
 * `https://matchwire.dev/schema/property/...` (the locked
 * `MATCHWIRE_PROPERTY_URI_BASE`). `laborConditions` is exported as ONE
 * opaque JSON-valued property under ONE locked URI (schema.org cannot
 * represent the group; splitting later is additive, merging scattered names
 * is not).
 */

/** `additionalProperty.propertyID` for the canonical `schemaVersion`. */
export const SCHEMA_VERSION_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/schemaVersion`;

/** `additionalProperty.propertyID` for the opaque `laborConditions` JSON value. */
export const LABOR_CONDITIONS_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/laborConditions`;

/**
 * `additionalProperty.propertyID` for the canonical `remote` classification.
 * The standard projection is lossy — only `"full"` has a schema.org
 * token (`jobLocationType: "TELECOMMUTE"`); `"hybrid"` and `"none"` would
 * export identically without this entry — so every present value also rides
 * here to keep the export lossless (ADR-0065 convention).
 */
export const REMOTE_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/remote`;

/**
 * `additionalProperty.propertyID` for the canonical `jobLocations` list. The
 * standard projection is lossy — `SchemaOrgPlace` is ONE region-bearing Place
 * (`addressRegion` required), so a multi-site list keeps only its first
 * region entry there and a whole-country entry has no correct Place spelling
 * at all (`addressRegion: "JP"` would be semantically wrong) — so whenever
 * the list carries more than the single-Place projection (two or more
 * entries, or any country entry) the WHOLE list also rides here to keep the
 * export lossless (ADR-0065 convention). A one-region list projects exactly
 * as the legacy single `jobLocation` did, with no carry.
 */
export const JOB_LOCATIONS_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/jobLocations`;

/**
 * `additionalProperty.propertyID` for the opaque `visaSponsorship` JSON value.
 * schema.org/JobPosting has no property for visa sponsorship, so —
 * like `laborConditions` — the entire group rides `additionalProperty` as ONE
 * opaque JSON-valued entry under this locked URI (ADR-0065 convention).
 */
export const VISA_SPONSORSHIP_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/visaSponsorship`;

/**
 * `additionalProperty.propertyID` for the opaque `relocationSupport` JSON
 * value. No schema.org property exists for relocation support either
 * (`jobBenefits` is lossy prose) — same opaque-JSON convention as above.
 */
export const RELOCATION_SUPPORT_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/relocationSupport`;

/**
 * `additionalProperty.propertyID` for the opaque `languageRequirements` JSON
 * value. schema.org/JobPosting has no structured
 * language-requirement property (`qualifications` is employer-authored prose
 * — generated text there would be lossy and non-round-trippable), so the
 * canonical array rides `additionalProperty` as ONE opaque JSON-valued entry
 * under this locked URI (ADR-0065 convention).
 */
export const LANGUAGE_REQUIREMENTS_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/languageRequirements`;

/**
 * `additionalProperty.propertyID` for the opaque `experienceRequirement`
 * JSON value. The standard projection is lossy — schema.org's
 * `OccupationalExperienceRequirements` carries `monthsOfExperience` but not
 * the free-text `detail` — so every present value also rides here to keep
 * the export lossless (ADR-0065 convention).
 */
export const EXPERIENCE_REQUIREMENT_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/experienceRequirement`;

/**
 * `additionalProperty.propertyID` for the opaque `educationRequirement` JSON value. The standard projection is
 * lossy — Google's `credentialCategory` token set has no "none" token ("no education requirement" would
 * vanish) and collapses master/doctorate into "postgraduate degree" — so every present value also rides here to
 * keep the export lossless (ADR-0065).
 */
export const EDUCATION_REQUIREMENT_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/educationRequirement`;

/**
 * `additionalProperty.propertyID` for the opaque `certificationRequirements`
 * JSON value. schema.org/JobPosting has no structured certification
 * property (`qualifications` is employer-authored prose, deliberately never
 * written by this projector), so the canonical array rides
 * `additionalProperty` as ONE opaque JSON-valued entry under this locked URI
 * (ADR-0065 convention).
 */
export const CERTIFICATION_REQUIREMENTS_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/certificationRequirements`;

/**
 * `additionalProperty.propertyID` for the opaque `skillRequirements` JSON
 * value. schema.org/JobPosting's `skills` is a bare string list with
 * no necessity/level vocabulary — projecting the structured entries there
 * would be lossy AND mutate the `skills` emission, so the canonical array
 * rides `additionalProperty` as ONE opaque JSON-valued entry under this
 * locked URI (ADR-0065 convention), and the
 * existing `document.skills` output stays byte-identical.
 */
export const SKILL_REQUIREMENTS_PROPERTY_ID = `${MATCHWIRE_PROPERTY_URI_BASE}/skillRequirements`;

export interface SchemaOrgPropertyValue {
  "@type": "PropertyValue";
  /** Locked matchwire URI identifying the property (ADR-0065 namespace). */
  propertyID: string;
  value: string;
}

/**
 * Standard `applicationContact` body — schema.org has a ContactPoint, so the
 * canonical `contact` projects there and rides no `additionalProperty`
 * (the ADR-0065 rule: a standard property when one exists). The note is the
 * point's `name` (the department or person the reader reaches).
 */
export interface SchemaOrgContactPoint {
  "@type": "ContactPoint";
  telephone?: string;
  email?: string;
  name?: string;
}

export interface SchemaOrgOrganization {
  "@type": "Organization";
  name: string;
  sameAs?: string;
  /**
   * Present iff the canonical `hiringOrganization.address` exists — the
   * recruiting entity's one-line address as the schema.org Text form of
   * `Organization.address` (a PostalAddress would invent structure the
   * canonical line does not carry).
   */
  address?: string;
}

export interface SchemaOrgPlace {
  "@type": "Place";
  address: {
    "@type": "PostalAddress";
    /** ISO 3166-1 alpha-2 country (the ISO 3166-2 code's prefix), e.g. "JP". */
    addressCountry: string;
    /** The full ISO 3166-2 subdivision code, e.g. "JP-13". */
    addressRegion: string;
  };
}

/** One `applicantLocationRequirements` entry. */
export interface SchemaOrgCountry {
  "@type": "Country";
  /**
   * ISO 3166-1 alpha-2 code (JapanDev's observed practice), or the sentinel
   * `"Anywhere"` (TokyoDev's) for a disclosed no-restriction posting.
   */
  name: string;
}

/** Standard `experienceRequirements` body — Google for Jobs reads `monthsOfExperience`. */
export interface SchemaOrgOccupationalExperienceRequirements {
  "@type": "OccupationalExperienceRequirements";
  /** `minYears * 12` — Google's unit is months; 0 truthfully means no experience required. */
  monthsOfExperience: number;
}

/**
 * Google's exact `credentialCategory` token strings (education-and-experience
 * structured data, verified 2026-07-09). `"professional certificate"` is
 * deliberately unused: it has no canonical source — the certifications axis
 * owns credential requirements and is not an ordered academic level.
 */
export type SchemaOrgCredentialCategory =
  | "high school"
  | "associate degree"
  | "bachelor degree"
  | "postgraduate degree";

/** Standard `educationRequirements` body. */
export interface SchemaOrgEducationalOccupationalCredential {
  "@type": "EducationalOccupationalCredential";
  credentialCategory: SchemaOrgCredentialCategory;
}

export interface SchemaOrgMonetaryAmount {
  "@type": "MonetaryAmount";
  currency: string;
  value: {
    "@type": "QuantitativeValue";
    minValue?: number;
    maxValue?: number;
    /**
     * The canonical salary unit (`YEAR` default) — schema.org
     * `QuantitativeValue.unitText` accepts the same period vocabulary.
     */
    unitText: SalaryRange["unit"];
  };
}

/** The emitted JSON-LD document. */
export interface SchemaOrgJobPosting {
  "@context": "https://schema.org";
  "@type": "JobPosting";
  title: string;
  description: string;
  employmentType?: EmploymentType;
  hiringOrganization: SchemaOrgOrganization;
  /** Present iff the canonical `contact` exists — the employer's published point of contact. */
  applicationContact?: SchemaOrgContactPoint;
  jobLocation?: SchemaOrgPlace;
  /**
   * `"TELECOMMUTE"` is the only schema.org token, and Google for Jobs reads
   * it as 100% remote — emitted only for `remote: "full"`.
   */
  jobLocationType?: "TELECOMMUTE";
  /** Always an array when present; orthogonal to `jobLocation`. */
  applicantLocationRequirements?: SchemaOrgCountry[];
  /**
   * Present iff the canonical `experienceRequirement` exists — `monthsOfExperience` is `minYears * 12`,
   * including `0` for no experience required. `detail` never enters this body; the lossless carry transports it.
   */
  experienceRequirements?: SchemaOrgOccupationalExperienceRequirements;
  /**
   * Present iff the canonical `educationRequirement` is AND its `minLevel` is not `"none"` — Google has no
   * "none" token; "no education requirement" rides only the lossless `additionalProperty` carry.
   */
  educationRequirements?: SchemaOrgEducationalOccupationalCredential;
  baseSalary?: SchemaOrgMonetaryAmount;
  skills?: string[];
  /**
   * ISO 8601 datetime — present only when the caller supplies
   * {@link SchemaOrgProjectionContext.publishedAt}. Publication is a
   * DB visibility fact (ADR-0082), never a canonical posting field.
   */
  datePosted?: string;
  /**
   * ISO 8601 datetime — present only when the caller supplies
   * {@link SchemaOrgProjectionContext.validThrough}. Expiry is a
   * surface publication policy, never derived here.
   */
  validThrough?: string;
  /**
   * Present only when the caller supplies
   * {@link SchemaOrgProjectionContext.directApply} — a fact about
   * the page hosting the JSON-LD, not about the posting.
   */
  directApply?: boolean;
  additionalProperty: SchemaOrgPropertyValue[];
}

/**
 * Surface-owned facts for the public projection — not posting
 * content, so none of these is (or becomes) a canonical `jobPostingSchema`
 * field. Callers own every value and policy; the projector only formats.
 */
export interface SchemaOrgProjectionContext {
  /** DB `jobs.published_at` (ADR-0082 truth source) → `datePosted`. */
  publishedAt?: Date;
  /** Caller-computed expiry policy → `validThrough`. */
  validThrough?: Date;
  /** Whether the hosting page itself accepts applications → `directApply`. */
  directApply?: boolean;
}

function projectJobLocation(posting: JobPosting, document: SchemaOrgJobPosting) {
  const jobLocations = jobLocationsOf(posting);
  const firstRegion = jobLocations.find((entry) => entry.includes("-"));
  if (firstRegion !== undefined) document.jobLocation = place(firstRegion);
}

function projectContextFields(
  context: SchemaOrgProjectionContext | undefined,
  document: SchemaOrgJobPosting,
) {
  if (context?.publishedAt !== undefined) document.datePosted = context.publishedAt.toISOString();
  if (context?.validThrough !== undefined) {
    document.validThrough = context.validThrough.toISOString();
  }
  if (context?.directApply !== undefined) document.directApply = context.directApply;
}

/**
 * Project a canonical posting to schema.org JobPosting JSON-LD. The caller is
 * expected to pass a PARSED {@link JobPosting} (this function never
 * validates). Standard fields map bijectively where the standard has the
 * field; `schemaVersion` and (when present) `laborConditions` ride under
 * `additionalProperty` with the locked matchwire.dev propertyIDs.
 *
 * The optional `context` carries surface-owned publication facts
 * (`datePosted` / `validThrough` / `directApply`) into the standard body.
 * Each present field is emitted verbatim (`Date` → `toISOString()`,
 * timezone-unambiguous UTC; booleans as-is, `false` preserved) and each
 * absent field omits its key. A context-less call omits all three fields, and
 * context never touches `additionalProperty`.
 *
 * `occupationalCategory` is deliberately not projected: canonical
 * `occupations` is a predicate axis of references to occupation rows (ADR-0237),
 * while `title` already carries the raw occupation text. No audited lossless
 * mapping to schema.org's category shape exists (research 03 §9).
 */
export function toSchemaOrgJobPosting(
  posting: JobPosting,
  context?: SchemaOrgProjectionContext,
): SchemaOrgJobPosting {
  const document: SchemaOrgJobPosting = {
    "@context": "https://schema.org",
    "@type": "JobPosting",
    title: posting.title,
    description: posting.description,
    hiringOrganization: {
      "@type": "Organization",
      name: posting.hiringOrganization.name,
      ...(posting.hiringOrganization.sameAs !== undefined
        ? { sameAs: posting.hiringOrganization.sameAs }
        : {}),
      ...(posting.hiringOrganization.address !== undefined
        ? { address: posting.hiringOrganization.address }
        : {}),
    },
    additionalProperty: additionalProperties(posting),
  };
  if (posting.employmentType !== undefined) document.employmentType = posting.employmentType;
  if (posting.contact !== undefined) document.applicationContact = contactPoint(posting.contact);
  // The read-through location list: the FIRST region entry (if any) becomes
  // the single standard Place — SchemaOrgPlace requires addressRegion, so a
  // country entry has no correct Place spelling and never projects there.
  // The lossless whole-list carry lives in additionalProperties.
  projectJobLocation(posting, document);
  // Only 100% remote has a schema.org token; "hybrid"/"none" omit the key
  // (their canonical value still rides additionalProperty).
  if (posting.remote === "full") document.jobLocationType = "TELECOMMUTE";
  if (posting.applicantLocation !== undefined) {
    document.applicantLocationRequirements = applicantLocationRequirements(
      posting.applicantLocation,
    );
  }
  if (posting.experienceRequirement !== undefined) {
    document.experienceRequirements = {
      "@type": "OccupationalExperienceRequirements",
      // Years → months, exactly; 0 is a truthful "0 months required".
      monthsOfExperience: posting.experienceRequirement.minYears * 12,
    };
  }
  // Only token-mappable levels have a standard body; "none" (no education requirement) omits the key
  // (its canonical value still rides additionalProperty).
  if (
    posting.educationRequirement !== undefined &&
    posting.educationRequirement.minLevel !== "none"
  ) {
    document.educationRequirements = {
      "@type": "EducationalOccupationalCredential",
      credentialCategory: EDUCATION_CREDENTIAL_CATEGORIES[posting.educationRequirement.minLevel],
    };
  }
  if (posting.baseSalary !== undefined) {
    document.baseSalary = {
      "@type": "MonetaryAmount",
      currency: posting.baseSalary.currency,
      value: {
        "@type": "QuantitativeValue",
        ...(posting.baseSalary.min !== undefined ? { minValue: posting.baseSalary.min } : {}),
        ...(posting.baseSalary.max !== undefined ? { maxValue: posting.baseSalary.max } : {}),
        unitText: posting.baseSalary.unit,
      },
    };
  }
  if (posting.skills !== undefined) document.skills = [...posting.skills];
  // Surface-owned context fields: pure formatting, no derivation or
  // defaults — the projector never computes an expiry or assumes directApply.
  projectContextFields(context, document);
  return document;
}

/**
 * Fixed canonical-ladder → Google `credentialCategory` token mapping. The
 * master/doctorate collapse into "postgraduate degree" is
 * lossy by design — the `additionalProperty` carry is lossless.
 */
const EDUCATION_CREDENTIAL_CATEGORIES: Record<
  Exclude<EducationLevel, "none">,
  SchemaOrgCredentialCategory
> = {
  high_school: "high school",
  associate: "associate degree",
  bachelor: "bachelor degree",
  master: "postgraduate degree",
  doctorate: "postgraduate degree",
};

/** Canonical contact → ContactPoint; each absent channel omits its key. */
function contactPoint(contact: JobContact): SchemaOrgContactPoint {
  return {
    "@type": "ContactPoint",
    ...(contact.phone !== undefined ? { telephone: contact.phone } : {}),
    ...(contact.email !== undefined ? { email: contact.email } : {}),
    ...(contact.note !== undefined ? { name: contact.note } : {}),
  };
}

/** `"JP-13"` → Place with `addressCountry: "JP"`, `addressRegion: "JP-13"`. */
function place(regionCode: string): SchemaOrgPlace {
  const [country] = regionCode.split("-", 1) as [string];
  return {
    "@type": "Place",
    address: {
      "@type": "PostalAddress",
      addressCountry: country,
      addressRegion: regionCode,
    },
  };
}

/**
 * `{ type: "anywhere" }` → the disclosed-no-restriction sentinel (one
 * `"Anywhere"` Country — distinguishable from the key being absent =
 * undisclosed); `{ type: "countries" }` → one Country per ISO 3166-1 alpha-2
 * code, order-preserving.
 */
function applicantLocationRequirements(
  applicantLocation: NonNullable<JobPosting["applicantLocation"]>,
): SchemaOrgCountry[] {
  if (applicantLocation.type === "anywhere") return [{ "@type": "Country", name: "Anywhere" }];
  return applicantLocation.countries.map((code) => ({ "@type": "Country", name: code }));
}

function additionalProperties(posting: JobPosting): SchemaOrgPropertyValue[] {
  const properties: SchemaOrgPropertyValue[] = [
    {
      "@type": "PropertyValue",
      propertyID: SCHEMA_VERSION_PROPERTY_ID,
      value: posting.schemaVersion,
    },
  ];
  if (posting.laborConditions !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: LABOR_CONDITIONS_PROPERTY_ID,
      // One opaque matchwire extension value (documented as such): the
      // canonical JSON serialization of the parsed group.
      value: JSON.stringify(posting.laborConditions satisfies LaborConditions),
    });
  }
  if (posting.remote !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: REMOTE_PROPERTY_ID,
      // The canonical enum value verbatim — keeps "hybrid"/"none" (both
      // token-less in the standard) distinguishable in the export.
      value: posting.remote satisfies RemoteWork,
    });
  }
  const jobLocations = jobLocationsOf(posting);
  if (jobLocations.length >= 2 || jobLocations.some((entry) => !entry.includes("-"))) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: JOB_LOCATIONS_PROPERTY_ID,
      // Lossless carry: the single-Place body keeps only the first region
      // entry and cannot express country entries at all, so a list beyond
      // one region rides here whole (order preserved). A one-region list
      // omits the entry — byte-identical to the legacy single-field export.
      value: JSON.stringify(jobLocations),
    });
  }
  if (posting.visaSponsorship !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: VISA_SPONSORSHIP_PROPERTY_ID,
      // One opaque matchwire extension value: the canonical JSON
      // serialization of the parsed group — no standard field exists.
      value: JSON.stringify(posting.visaSponsorship satisfies VisaSponsorship),
    });
  }
  if (posting.relocationSupport !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: RELOCATION_SUPPORT_PROPERTY_ID,
      value: JSON.stringify(posting.relocationSupport satisfies RelocationSupport),
    });
  }
  if (posting.languageRequirements !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: LANGUAGE_REQUIREMENTS_PROPERTY_ID,
      value: JSON.stringify(posting.languageRequirements satisfies LanguageRequirement[]),
    });
  }
  if (posting.experienceRequirement !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: EXPERIENCE_REQUIREMENT_PROPERTY_ID,
      // Lossless carry: the standard body drops `detail`.
      value: JSON.stringify(posting.experienceRequirement satisfies ExperienceRequirement),
    });
  }
  if (posting.educationRequirement !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: EDUCATION_REQUIREMENT_PROPERTY_ID,
      // Lossless carry: the Google token set has no "none" and
      // collapses master/doctorate — the canonical value survives here.
      value: JSON.stringify(posting.educationRequirement satisfies EducationRequirement),
    });
  }
  if (posting.certificationRequirements !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: CERTIFICATION_REQUIREMENTS_PROPERTY_ID,
      // Same opaque-JSON convention: the canonical parsed array
      // serialized verbatim, order preserved — no standard field exists.
      value: JSON.stringify(posting.certificationRequirements satisfies CertificationRequirement[]),
    });
  }
  if (posting.skillRequirements !== undefined) {
    properties.push({
      "@type": "PropertyValue",
      propertyID: SKILL_REQUIREMENTS_PROPERTY_ID,
      // Same opaque-JSON convention: the canonical parsed
      // array serialized verbatim, order preserved — schema.org `skills` has
      // no necessity/level vocabulary and its emission stays untouched.
      value: JSON.stringify(posting.skillRequirements satisfies SkillRequirement[]),
    });
  }
  return properties;
}
