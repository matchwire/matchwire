import type { CandidateProfile, WorkEntry } from "./candidate";

/**
 * The duplicate keys of the profile's list sections: which two entries of one
 * section are exact duplicates. The import review keys its entries by it.
 */

/** The list sections whose entries have a duplicate key. */
export const IMPORT_ARRAY_SECTIONS = [
  "work",
  "education",
  "skills",
  "languages",
  "certificates",
  "awards",
  "publications",
  "projects",
  "volunteer",
  "interests",
] as const;

export type ImportArraySection = (typeof IMPORT_ARRAY_SECTIONS)[number];

/**
 * Duplicate key for a work entry: the canonical 4-tuple, exact match (values
 * are schema-trimmed already; absent optional dates key as `""`) — one
 * work-identity vocabulary repo-wide.
 */
export function workKey(
  entry: Pick<WorkEntry, "name" | "position" | "startDate" | "endDate">,
): string {
  return JSON.stringify([entry.name, entry.position, entry.startDate ?? "", entry.endDate ?? ""]);
}

/** Exact-match tuple key: absent optional parts key as `""`, values trimmed. */
function tupleKey(parts: readonly (string | undefined)[]): string {
  return JSON.stringify(parts.map((part) => (part ?? "").trim()));
}

export type ArrayEntry<K extends ImportArraySection> = NonNullable<CandidateProfile[K]>[number];

/**
 * Duplicate-key tuples per array section. Exact match on
 * trimmed values, no case folding so skills stay raw-verbatim.
 */
const DUPLICATE_KEYERS: { [K in ImportArraySection]: (entry: ArrayEntry<K>) => string } = {
  work: workKey,
  education: (entry) =>
    tupleKey([entry.institution, entry.area, entry.studyType, entry.startDate, entry.endDate]),
  skills: (entry) => tupleKey([entry.name]),
  languages: (entry) => tupleKey([entry.language]),
  certificates: (entry) => tupleKey([entry.name, entry.issuer, entry.date]),
  awards: (entry) => tupleKey([entry.title, entry.awarder, entry.date]),
  publications: (entry) => tupleKey([entry.name, entry.publisher, entry.releaseDate]),
  projects: (entry) => tupleKey([entry.name, entry.startDate, entry.endDate]),
  volunteer: (entry) =>
    tupleKey([entry.organization, entry.position, entry.startDate, entry.endDate]),
  interests: (entry) => tupleKey([entry.name]),
};

/**
 * The exact-match duplicate key of one array-section entry, exposed for review
 * bookkeeping (the conflict
 * detector wraps it in identity normalization; the `resolved` record keys
 * draft entries by it). One entry-identity vocabulary repo-wide.
 */
export function duplicateEntryKey<K extends ImportArraySection>(
  section: K,
  entry: ArrayEntry<K>,
): string {
  return DUPLICATE_KEYERS[section](entry);
}
