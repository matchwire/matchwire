import { COMPANY_IMPORT_SECTION_HEADINGS, JOB_IMPORT_SECTION_HEADINGS } from "@matchwire/prompts";
import {
  COMPANY_IMPORT_ARRAY_LIMITS,
  COMPANY_IMPORT_STRING_LIMITS,
  JOB_BRIEF_IMPORT_ENTRY_KEYS,
  JOB_IMPORT_ARRAY_LIMITS,
  JOB_IMPORT_STRING_LIMITS,
  normalizeSkillTerm,
  scanProhibitedText,
  type StringLimitViolation,
  stringLimitViolations,
} from "@matchwire/schema";

/**
 * Repair formatting before validation without truncating content. Remove prohibited
 * criteria before a reviewer can see them. Retry once for length violations and drop only
 * fields still over the limit so one bad field cannot discard the whole draft.
 */

export type OrgImportFace = "company" | "job";

/** One observed degradation: the field's path identity + the closed reason. Never carries content. */
export interface OrgImportFieldDrop {
  readonly field: string;
  readonly reason: "prohibited" | "over_limit";
}

/** Any Japanese script (hiragana / katakana / kanji) — the deterministic half of the heading verdict. */
const JAPANESE_SCRIPT = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/u;

/** An ATX heading line: 1–6 `#` at line start, whitespace, then the title. */
const HEADING_LINE = /^(#{1,6})[ \t]+(.*)$/;

/** The heading level (`###`) the canonical section headings are written at. */
const CANONICAL_HEADING_LEVEL = 3;

/**
 * Demote non-canonical Markdown headings to plain text (R1): the heading
 * MARK is stripped, the content stays. Demoted deterministically: any
 * non-level-3 heading, a level-3 heading that carries Japanese script but is
 * not exactly canonical, and the second-plus occurrence of a canonical
 * heading. A NON-Japanese level-3 heading passes untouched — the prompt
 * allows translated headings for non-Japanese material, and the translation
 * set is open, so it is accepted as a documented conservative blind spot
 * rather than guessed at.
 */
export function demoteNonCanonicalHeadings(markdown: string, canonical: readonly string[]): string {
  const seen = new Set<string>();
  return markdown
    .split("\n")
    .map((line) => {
      const match = HEADING_LINE.exec(line);
      if (match === null) return line;
      const [, marks = "", rest = ""] = match;
      const title = rest.trim();
      if (marks.length === CANONICAL_HEADING_LEVEL) {
        if (canonical.includes(title)) {
          if (!seen.has(title)) {
            seen.add(title);
            return line;
          }
          return title;
        }
        if (!JAPANESE_SCRIPT.test(title)) return line;
      }
      return title;
    })
    .join("\n");
}

/**
 * Keep the first trimmed spelling for each normalized skill. A required skill takes
 * precedence over the same preferred skill. Omit empty arrays to satisfy `min(1)` and
 * leave non-arrays for the schema to reject.
 */
function sanitizeSkillLanes(record: Record<string, unknown>): Record<string, unknown> {
  const out = { ...record };
  const requiredKeys = new Set<string>();
  for (const lane of ["skillsRequired", "skillsPreferred"] as const) {
    const raw = out[lane];
    if (!Array.isArray(raw)) continue;
    const seen = new Set<string>();
    const entries: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== "string") continue;
      const name = entry.trim();
      if (name === "") continue;
      const key = normalizeSkillTerm(name);
      if (key === "" || seen.has(key)) continue;
      if (lane === "skillsPreferred" && requiredKeys.has(key)) continue;
      seen.add(key);
      entries.push(name);
    }
    if (lane === "skillsRequired") for (const key of seen) requiredKeys.add(key);
    if (entries.length === 0) delete out[lane];
    else out[lane] = entries;
  }
  return out;
}

/** Clamp over-long top-level arrays to their schema ceiling: first N items survive (item drop, never string truncation). */
function clampArrays(
  record: Record<string, unknown>,
  limits: Readonly<Record<string, number>>,
): Record<string, unknown> {
  const out = { ...record };
  for (const [field, max] of Object.entries(limits)) {
    const value = out[field];
    if (Array.isArray(value) && value.length > max) out[field] = value.slice(0, max);
  }
  return out;
}

/**
 * R2 — the legal pre-lint: each of the four private-brief candidate fields
 * is scanned with the ADR-0146 lexicon core, and a field with any hit drops
 * ALONE (field-granular degradation, ADR-0176 pattern) — the description,
 * skill lanes, and clean brief fields survive. The drop record carries the
 * field name only, never the text or the matched expression.
 */
function dropProhibitedBriefFields(record: Record<string, unknown>): {
  record: Record<string, unknown>;
  drops: OrgImportFieldDrop[];
} {
  const out = { ...record };
  const drops: OrgImportFieldDrop[] = [];
  for (const field of Object.keys(JOB_BRIEF_IMPORT_ENTRY_KEYS)) {
    const value = out[field];
    if (typeof value !== "string") continue;
    if (scanProhibitedText(value).length > 0) {
      delete out[field];
      drops.push({ field, reason: "prohibited" });
    }
  }
  return { record: out, drops };
}

/**
 * R1 + R2 in the spec's order for one face. Non-object values pass through
 * untouched — shape is the strict boundary parse's verdict, not this
 * module's. A description/intro whose demotion leaves nothing but
 * whitespace loses its key (the trimmed-non-empty boundary would otherwise
 * fail the whole fragment over an empty string).
 */
export function sanitizeOrgImportRecord(
  face: OrgImportFace,
  value: unknown,
): { record: unknown; drops: OrgImportFieldDrop[] } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { record: value, drops: [] };
  }
  let record: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  const drops: OrgImportFieldDrop[] = [];
  const markdownField = face === "job" ? "description" : "intro";
  const headings = face === "job" ? JOB_IMPORT_SECTION_HEADINGS : COMPANY_IMPORT_SECTION_HEADINGS;
  const markdown = record[markdownField];
  if (typeof markdown === "string") {
    const demoted = demoteNonCanonicalHeadings(markdown, headings).trim();
    if (demoted === "") delete record[markdownField];
    else record[markdownField] = demoted;
  }
  if (face === "job") {
    record = clampArrays(sanitizeSkillLanes(record), JOB_IMPORT_ARRAY_LIMITS);
    const linted = dropProhibitedBriefFields(record);
    record = linted.record;
    drops.push(...linted.drops);
  } else {
    record = clampArrays(record, COMPANY_IMPORT_ARRAY_LIMITS);
  }
  return { record, drops };
}

/** Every over-ceiling string in the record, by the face's own rule table (R3's arbitration input). */
export function orgImportLengthViolations(
  face: OrgImportFace,
  value: unknown,
): StringLimitViolation[] {
  return stringLimitViolations(
    value,
    face === "job" ? JOB_IMPORT_STRING_LIMITS : COMPANY_IMPORT_STRING_LIMITS,
  );
}

/**
 * R3's terminal drop (after the one re-extraction, ADR-0153 — never a
 * truncation): a standalone over-ceiling field (description / intro / brief
 * candidates) drops alone; a violation inside an ARRAY drops that index
 * whole — for string lanes the item IS the entry, and for facts/links every
 * picked field is identity, so the entry cannot stand without it. Every
 * employer-import array is top-level, so the entry index is always the
 * path's second segment. An emptied array loses its key (`min(1)`).
 */
export function dropOrgOverLimitFields(
  face: OrgImportFace,
  value: unknown,
): { record: unknown; drops: OrgImportFieldDrop[] } {
  const violations = orgImportLengthViolations(face, value);
  const hasNothingToDrop =
    violations.length === 0 || value === null || typeof value !== "object" || Array.isArray(value);
  if (hasNothingToDrop) {
    return { record: value, drops: [] };
  }
  const record = structuredClone(value) as Record<string, unknown>;
  const drops: OrgImportFieldDrop[] = [];
  const removals = new Map<string, Set<number>>();
  for (const violation of violations) {
    const [head, index] = violation.path;
    if (typeof head !== "string") continue;
    if (typeof index !== "number") {
      if (head in record) {
        delete record[head];
        drops.push({ field: head, reason: "over_limit" });
      }
      continue;
    }
    const indexes = removals.get(head) ?? new Set<number>();
    if (!indexes.has(index)) {
      indexes.add(index);
      removals.set(head, indexes);
      drops.push({ field: violation.path.join("."), reason: "over_limit" });
    }
  }
  for (const [field, indexes] of removals) {
    const parent = record[field];
    if (!Array.isArray(parent)) continue;
    for (const index of [...indexes].sort((a, b) => b - a)) parent.splice(index, 1);
    if (parent.length === 0) delete record[field];
  }
  return { record, drops };
}
