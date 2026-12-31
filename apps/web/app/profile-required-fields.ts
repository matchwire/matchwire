import {
  awardSchema,
  candidateBasicsSchema,
  certificateSchema,
  educationEntrySchema,
  ENTRY_SECTION_FIELDS,
  type EntrySection,
  languageSkillSchema,
  projectSchema,
  publicationSchema,
  skillSchema,
  volunteerEntrySchema,
  workEntrySchema,
} from "@matchwire/schema";
import type { z } from "zod";

/**
 * The profile editor's required-field vocabulary, DERIVED from the canonical
 * contract: an exposed form field is required exactly when its schema rejects
 * `undefined`. The form markers (`Field required`), the pre-save live
 * feedback, and the save-time issue translation all read this one map, so a
 * contract change propagates to the UI without re-enumeration.
 */

export type ProfileFieldSection = "basics" | EntrySection;

type FieldSchemas = Readonly<Record<string, z.ZodType>>;

const ENTRY_SCHEMAS = {
  work: workEntrySchema,
  education: educationEntrySchema,
  skills: skillSchema,
  languages: languageSkillSchema,
  certificates: certificateSchema,
  awards: awardSchema,
  publications: publicationSchema,
  projects: projectSchema,
  volunteer: volunteerEntrySchema,
} as const satisfies Record<EntrySection, { shape: FieldSchemas }>;

function requiredKeysOf(shape: FieldSchemas, exposed: readonly string[]): readonly string[] {
  return exposed.filter((key) => {
    const field = shape[key];
    return field !== undefined && !field.safeParse(undefined).success;
  });
}

/**
 * Text fields whose schema accepts a value but rejects a BLANK one — the
 * `trimmedNonEmpty` shape. Every required text field qualifies, and so does an
 * optional one like `basics.name`: absent is fine, "   " is not.
 * Probing with a plain string keeps structured fields (location, profiles) and
 * format-checked ones (email, which owns its copy) out of this set.
 *
 * `basics.name` carries no "required" legend: the only basics rule
 * is the save choke's "a basics write cannot drop a STORED name", which
 * depends on the stored document, not on the field — a person with no name
 * yet saves basics without one, and the section chip for unconfirmed fields is the nudge.
 */
function blankRejectingKeysOf(shape: FieldSchemas, exposed: readonly string[]): readonly string[] {
  return exposed.filter((key) => {
    const field = shape[key];
    if (field === undefined) return false;
    return field.safeParse("x").success && !field.safeParse("   ").success;
  });
}

function deriveRequiredFieldKeys(): Readonly<Record<ProfileFieldSection, readonly string[]>> {
  const derived = {
    // Basics has no entry-form exposure list; every schema key is a candidate.
    basics: requiredKeysOf(candidateBasicsSchema.shape, Object.keys(candidateBasicsSchema.shape)),
  } as Record<ProfileFieldSection, readonly string[]>;
  for (const section of Object.keys(ENTRY_SCHEMAS) as EntrySection[]) {
    derived[section] = requiredKeysOf(ENTRY_SCHEMAS[section].shape, ENTRY_SECTION_FIELDS[section]);
  }
  return derived;
}

export const PROFILE_REQUIRED_FIELD_KEYS = deriveRequiredFieldKeys();

function deriveBlankRejectingFieldKeys(): Readonly<Record<ProfileFieldSection, readonly string[]>> {
  const derived = {
    basics: blankRejectingKeysOf(
      candidateBasicsSchema.shape,
      Object.keys(candidateBasicsSchema.shape),
    ),
  } as Record<ProfileFieldSection, readonly string[]>;
  for (const section of Object.keys(ENTRY_SCHEMAS) as EntrySection[]) {
    derived[section] = blankRejectingKeysOf(
      ENTRY_SCHEMAS[section].shape,
      ENTRY_SECTION_FIELDS[section],
    );
  }
  return derived;
}

export const PROFILE_BLANK_REJECTING_FIELD_KEYS = deriveBlankRejectingFieldKeys();

/** Whether this exposed field key is required by the canonical contract. */
export function isRequiredProfileField(section: ProfileFieldSection, key: string): boolean {
  return PROFILE_REQUIRED_FIELD_KEYS[section].includes(key);
}
