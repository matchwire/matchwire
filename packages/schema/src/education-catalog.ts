import { normalizeSkillTerm } from "./candidate-facets";

/**
 * The candidate-side education-level vocabulary (ADR-0176): the job-side
 * `EDUCATION_LEVELS` ladder without `"none"` — a disclosed not-required is a
 * requirement statement, never an attribute a candidate holds. The order is
 * load-bearing (`high_school < associate < bachelor < master < doctorate`)
 * and a test pins the suffix relationship against `EDUCATION_LEVELS` so the
 * two sides can never drift.
 *
 * Education is two-layered, the opposite ruling from languages (ADR-0174):
 * `studyType` stays the raw verbatim wording — an OPEN vocabulary ("MBA",
 * a named accelerated program, a degree with a major are all legitimate
 * values the ladder cannot own) — while the structured `level` carries the
 * coded rung whenever the wording maps. The skills raw-verbatim precedent,
 * not the language enum-only one.
 */
export const CANDIDATE_EDUCATION_LEVELS = [
  "high_school",
  "associate",
  "bachelor",
  "master",
  "doctorate",
] as const;
export type CandidateEducationLevel = (typeof CANDIDATE_EDUCATION_LEVELS)[number];

/**
 * Study-type wording → level, one table per rung: the four locales' curated
 * editor options (`profile:editor.studyType.*`) plus a minimal set of
 * unambiguous aliases. Deliberately NOT exhaustive — an unmapped wording is
 * a legitimate open-vocabulary value that keeps only its raw text; the table
 * grows one observed value at a time (the ADR-0174 allowlist governance).
 */
export const STUDY_TYPE_ALIASES: Readonly<Record<CandidateEducationLevel, readonly string[]>> = {
  high_school: ["High school", "高等学校", "高中", "高校"],
  associate: [
    "College of technology (KOSEN)",
    "高等専門学校",
    "高等专门学校（KOSEN）",
    "高等專門學校（KOSEN）",
    "Vocational school",
    "専門学校",
    "职业学校",
    "職業學校",
    "短期大学",
    "短大",
    "junior college",
  ],
  bachelor: ["Bachelor", "学士", "學士", "Bachelor's degree"],
  master: ["Master", "修士", "硕士", "碩士", "Master's degree"],
  doctorate: ["Doctorate", "博士", "PhD", "Ph.D.", "Doctor"],
};

/**
 * Folded wording→level lookup — the one normalization table shared by the
 * write choke, and (as the source of the committed SQL mapping) the data
 * migration. Keys fold with `normalizeSkillTerm`; first owner wins.
 */
export const STUDY_TYPE_LOOKUP: ReadonlyMap<string, CandidateEducationLevel> = (() => {
  const lookup = new Map<string, CandidateEducationLevel>();
  const claim = (name: string, level: CandidateEducationLevel) => {
    const key = normalizeSkillTerm(name);
    if (!lookup.has(key)) lookup.set(key, level);
  };
  for (const level of CANDIDATE_EDUCATION_LEVELS) claim(level, level);
  for (const level of CANDIDATE_EDUCATION_LEVELS) {
    for (const alias of STUDY_TYPE_ALIASES[level]) claim(alias, level);
  }
  return lookup;
})();

/**
 * Resolve a study-type wording (or a level code) to its ladder rung, or
 * `undefined` when the table has no owner for it — the open-vocabulary case,
 * where the raw text alone is the claim.
 */
export function educationLevelOfStudyType(raw: string): CandidateEducationLevel | undefined {
  return STUDY_TYPE_LOOKUP.get(normalizeSkillTerm(raw));
}

/**
 * Deterministic write-time normalization of the education section, applied
 * BEFORE the schema parse (the `normalizeLanguages` placement): whenever an
 * entry's `studyType` wording maps, the mapped rung OWNS `level` and
 * overwrites it — the self-consistency rule that keeps `level` from going
 * stale when a client rewrites `studyType` without sending `level`
 * (ADR-0176). An unmappable or absent `studyType` leaves `level` untouched,
 * preserving an explicit level from CV extraction or an MCP client.
 * `studyType` itself and every other field are never written. Garbage
 * shapes and out-of-vocabulary `level` values pass through untouched for
 * the strict parse to reject loudly (the `normalizeMobility` discipline).
 * Pure, idempotent, total over raw stored documents, and same-reference
 * when nothing changes.
 */
export function normalizeEducation<T extends { education?: unknown }>(profile: T): T {
  const education = profile.education;
  if (!Array.isArray(education)) return profile;
  let changed = false;
  const next = education.map((entry) => {
    const isNonRecordEntry = entry === null || typeof entry !== "object" || Array.isArray(entry);
    if (isNonRecordEntry) return entry;
    const record = entry as Record<string, unknown>;
    if (typeof record.studyType !== "string") return entry;
    const level = educationLevelOfStudyType(record.studyType);
    if (level === undefined || record.level === level) return entry;
    changed = true;
    return { ...record, level };
  });
  return changed ? { ...profile, education: next } : profile;
}
