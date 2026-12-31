import type { CandidateProfile } from "./candidate";
import { MATCHWIRE_SCHEMA_URI_BASE } from "./version";

/**
 * The locked extension namespace (ADR-0065): once external documents are
 * written with these names, renaming means migrating every row.
 *
 * On boundary export, matchwire-specific data never becomes scattered `x_*`
 * keys; it lives under the single `x_matchwire` namespace key:
 * - top-level: the JP first-class fields listed in {@link jpExtensionFields}
 *   (plus `schemaVersion`, so imports round-trip losslessly);
 * - per entry (work/skills items): the entry's `provenance` / `proficiency`.
 *
 * On schema.org projection (future), each JP field becomes an
 * `additionalProperty` whose `propertyID` is the URI locked here.
 */

/** URI namespace for schema.org `additionalProperty.propertyID` values. */
export const MATCHWIRE_PROPERTY_URI_BASE = `${MATCHWIRE_SCHEMA_URI_BASE}/property`;

/** The JP first-class candidate-profile fields that standards do not carry. */
export type JpExtensionFieldName = Extract<
  keyof CandidateProfile,
  | "desiredSalaries"
  | "currentSalary"
  | "mobility"
  | "languages"
  | "desiredLocations"
  | "sideJobDesire"
  | "openToWork"
  | "availability"
  | "desiredOccupations"
  | "desiredOfficeFrequency"
  | "desiredEmploymentTypes"
>;

export interface JpExtensionFieldMapping {
  /** Key under the top-level `x_matchwire` object on JSON Resume export. */
  readonly xMatchwireKey: string;
  /** schema.org `additionalProperty.propertyID` URI (locked namespace). */
  readonly propertyId: string;
}

const mapping = (name: JpExtensionFieldName): JpExtensionFieldMapping => ({
  xMatchwireKey: name,
  propertyId: `${MATCHWIRE_PROPERTY_URI_BASE}/${name}`,
});

/**
 * The locked JP-field mapping table. Tests assert the table covers exactly
 * the JP first-class fields of the canonical schema and that every URI stays
 * inside the locked namespace.
 */
export const jpExtensionFields = {
  // Desired-salary floor per currency (research 16 §6).
  desiredSalaries: mapping("desiredSalaries"),
  currentSalary: mapping("currentSalary"),
  mobility: mapping("mobility"),
  languages: mapping("languages"),
  desiredLocations: mapping("desiredLocations"),
  // Intent-expression fields.
  sideJobDesire: mapping("sideJobDesire"),
  openToWork: mapping("openToWork"),
  availability: mapping("availability"),
  // Desired occupations (canonical and verbatim variants, ADR-0102).
  desiredOccupations: mapping("desiredOccupations"),
  // Work arrangement (contiguous range over six office-frequency levels).
  desiredOfficeFrequency: mapping("desiredOfficeFrequency"),
  // Desired employment types (shared closed vocabulary, mobility-dependent).
  desiredEmploymentTypes: mapping("desiredEmploymentTypes"),
} as const satisfies Record<JpExtensionFieldName, JpExtensionFieldMapping>;
