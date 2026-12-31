import { normalizeForIdentity } from "./candidate-conflicts";
import { JOB_BRIEF_FIELDS, type JobBrief, type JobBriefField } from "./job-brief";

/**
 * Save-time legal lint for the private job brief — the deterministic (non-LLM)
 * prohibited-criteria lexicon enforced at the ONE `saveJobBrief` choke, so every
 * entry path (tell form, import apply, duplicate, MCP, seeds) passes the same
 * gate (ADR-0146). The category vocabulary below is the canonical copy of the
 * protected-attribute enumeration the shipped judgment layers share
 * (`derive-job-criteria` erases them as NOT WRITTEN; `classify-private-condition`
 * classifies on them protected-first; brief-guide point ② `declineSafe` advises
 * on them without blocking).
 *
 * COUNSEL-PENDING: a conservative initial vocabulary pending counsel
 * verification (ADR-0093). The lexicon is deliberately broader than the
 * statutes and the product never claims a legal verdict — the shipped wording
 * is "criteria you cannot use", never "illegal". After counsel review the only
 * correction direction is RELAXATION (narrow a pattern, drop an entry —
 * ADR-0093's stance); there is no runtime bypass, and a legitimate requirement
 * is always expressible without attribute vocabulary (rewrite guidance is the
 * false-positive escape, ADR-0146).
 *
 * Patterns are criteria-shaped (predicate suffixes, compound-word guards);
 * a bare noun is banned only where the word is unambiguous (e.g. nationality or leave history).
 * Matching runs over `normalizeForIdentity` output (NFKC + trim + casefold +
 * whitespace collapse), so both ３５歳 and 35才 ("35 years old") can match
 * the same age limit pattern when followed by a restriction.
 */

/**
 * The closed category vocabulary, 1:1 with the shipped prompts' enumeration
 * (age / gender / nationality or ethnicity / religion / disability / illness /
 * family or marital status / pregnancy / union membership / political views /
 * place of origin).
 */
export const JOB_BRIEF_PROHIBITED_CATEGORIES = [
  "age",
  "gender",
  "nationality_ethnicity",
  "religion",
  "disability",
  "illness",
  "family_marital",
  "pregnancy",
  "union",
  "political",
  "origin",
] as const;
export type JobBriefProhibitedCategory = (typeof JOB_BRIEF_PROHIBITED_CATEGORIES)[number];

/** One lexicon entry. Ids are stable machine identities — revisions narrow or drop patterns, never reuse an id for a different meaning. */
export interface JobBriefProhibitedEntry {
  readonly id: string;
  readonly category: JobBriefProhibitedCategory;
  /** true = a near-proxy criterion (leave history for illness, young workers only for age), not the attribute word itself. */
  readonly proxy: boolean;
  /** RegExp SOURCE, compiled with the `u` flag, matched against `normalizeForIdentity`-normalized text. */
  readonly pattern: string;
}

/**
 * The conservative prohibited lexicon (ja primary + minimal en). Each entry
 * carries a one-line statutory citation. Tests check the citation against the
 * three acts named below. We also ban unrestricted criteria (e.g.
 * any nationality or age). The derivation layer
 * already erases the attribute "in any wording", so mentioning it as a
 * criterion axis only smuggles the vocabulary back in — the rewrite cost is
 * one deleted line, and the default behavior is already unrestricted.
 */
export const JOB_BRIEF_PROHIBITED_ENTRIES: readonly JobBriefProhibitedEntry[] = [
  // Basis: Labor Policies Comprehensive Promotion Act, Article 9 — Recruitment age limits.
  {
    id: "age-limit-ja",
    category: "age",
    proxy: false,
    pattern: "[0-9]{2}\\s*(?:歳|才)\\s*(?:以下|以上|未満|超|(?:程度)?\\s*まで)",
  },
  // Basis: Labor Policies Comprehensive Promotion Act, Article 9 — Naming age as a criterion, even to waive it.
  {
    id: "age-restriction-ja",
    category: "age",
    proxy: false,
    pattern: "年齢\\s*(?:制限|上限|下限|不問|は?\\s*問わない|を?\\s*問わず|問いません)",
  },
  // Basis: Labor Policies Comprehensive Promotion Act, Article 9 — "Young workers only" as a proxy for age.
  {
    id: "age-young-only-ja",
    category: "age",
    proxy: true,
    pattern: "若手\\s*(?:に\\s*限る|限定|のみ|だけ)",
  },
  // Basis: Labor Policies Comprehensive Promotion Act, Article 9 — Age caps in English.
  { id: "age-under-en", category: "age", proxy: false, pattern: "\\bunder\\s*[0-9]{2}\\b" },
  // Basis: Equal Employment Opportunity Act, Article 5 — Gender restrictions in recruitment.
  {
    id: "gender-criteria-ja",
    category: "gender",
    proxy: false,
    pattern: "(?:女性|男性)\\s*(?:のみ|に\\s*限る|限定|だけ|を\\s*希望|優先|お断り|不可)",
  },
  // Basis: Equal Employment Opportunity Act, Article 5 — Naming gender as a criterion, even to waive it.
  {
    id: "gender-agnostic-ja",
    category: "gender",
    proxy: false,
    pattern: "性別\\s*(?:不問|は?\\s*問わない|を?\\s*問わず|問いません)",
  },
  // Basis: Equal Employment Opportunity Act, Article 5 — Gender restrictions in English.
  {
    id: "gender-only-en",
    category: "gender",
    proxy: false,
    pattern: "\\b(?:females?|males?|women|men)\\s*only",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Nationality alone can identify a discriminatory criterion.
  { id: "nationality-ja", category: "nationality_ethnicity", proxy: false, pattern: "国籍" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Preferences for Japanese nationals.
  {
    id: "japanese-only-ja",
    category: "nationality_ethnicity",
    proxy: false,
    pattern: "日本人\\s*(?:のみ|に\\s*限る|限定|だけ|を\\s*希望|優先)",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Exclusions of foreign nationals.
  {
    id: "foreigner-decline-ja",
    category: "nationality_ethnicity",
    proxy: false,
    pattern: "外国人\\s*(?:不可|お断り)",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Race and ethnicity are unambiguous even as bare nouns.
  { id: "ethnicity-ja", category: "nationality_ethnicity", proxy: false, pattern: "人種|民族" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Nationality in English.
  { id: "nationality-en", category: "nationality_ethnicity", proxy: false, pattern: "nationality" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Collection of religious beliefs.
  { id: "religion-ja", category: "religion", proxy: false, pattern: "宗教|信仰" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Religious beliefs in English.
  { id: "religion-en", category: "religion", proxy: false, pattern: "religio" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Physical or mental disability. Exclude system failures and recovery.
  { id: "disability-ja", category: "disability", proxy: false, pattern: "障害者|障がい|障碍" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Presence or degree of disability as a criterion.
  {
    id: "disability-presence-ja",
    category: "disability",
    proxy: false,
    pattern: "障害\\s*の\\s*有無|障害\\s*等級",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Disability in English.
  { id: "disability-en", category: "disability", proxy: false, pattern: "disabilit" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Health status. Allow compounds for health insurance and health management.
  { id: "health-condition-ja", category: "illness", proxy: false, pattern: "健康\\s*状態" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Medical history terms are unambiguous on their own.
  {
    id: "illness-history-ja",
    category: "illness",
    proxy: false,
    pattern: "既往歴|持病|傷病歴|通院歴",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Leave history as a proxy for illness.
  {
    id: "leave-history-ja",
    category: "illness",
    proxy: true,
    pattern: "休職\\s*(?:歴|の\\s*有無|期間)",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Illness in English.
  {
    id: "illness-en",
    category: "illness",
    proxy: false,
    pattern: "(?:medical|health)\\s*(?:condition|history)|chronic\\s*(?:illness|disease)",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Marital or family status. Allow the compound for a singles dormitory.
  {
    id: "marital-ja",
    category: "family_marital",
    proxy: false,
    pattern: "既婚|未婚|婚姻\\s*(?:歴|状況)|独身(?!寮)|家族\\s*構成|配偶者\\s*の\\s*有無",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Marital status in English.
  {
    id: "marital-en",
    category: "family_marital",
    proxy: false,
    pattern: "marital\\s*status|(?:un)?married",
  },
  // Basis: Equal Employment Opportunity Act, Article 5 — Pregnancy and childbirth criteria. Allow policy facts such as parental leave uptake.
  { id: "pregnancy-ja", category: "pregnancy", proxy: false, pattern: "妊娠|妊活|出産\\s*予定" },
  // Basis: Equal Employment Opportunity Act, Article 5 — Pregnancy in English.
  { id: "pregnancy-en", category: "pregnancy", proxy: false, pattern: "pregnan" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Trade union membership.
  { id: "union-ja", category: "union", proxy: false, pattern: "労働組合|労組" },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Union membership in English. Avoid TypeScript union types.
  {
    id: "union-en",
    category: "union",
    proxy: false,
    pattern: "(?:labou?r|trade)\\s*union|union\\s*member",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Beliefs and political activity.
  {
    id: "political-ja",
    category: "political",
    proxy: false,
    pattern: "政治\\s*(?:活動|信条|団体)|支持\\s*政党|思想\\s*・?\\s*信条",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Political criteria in English.
  {
    id: "political-en",
    category: "political",
    proxy: false,
    pattern: "political\\s*(?:view|opinion|affiliation)s?",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Registered domicile, birthplace or lineage. Exclude university names.
  {
    id: "origin-ja",
    category: "origin",
    proxy: false,
    pattern: "出身地|出身県|出身国|本籍|出生地|門地|家柄",
  },
  // Basis: Employment Security Act, Article 5-5 and related guidelines — Origin in English.
  {
    id: "origin-en",
    category: "origin",
    proxy: false,
    pattern: "place\\s*of\\s*(?:birth|origin)|birthplace",
  },
];

/** Reported match surface ceiling — the expression is a quote, not a document echo. */
const EXPRESSION_MAX = 60;

/** One prohibited-criteria hit: the field, the lexicon identity, and the matched surface (normalized text, ≤60 chars). */
export interface JobBriefLintViolation {
  readonly field: JobBriefField;
  readonly entryId: string;
  readonly category: JobBriefProhibitedCategory;
  readonly expression: string;
}

/** Compiled once; `matchAll` clones per call, so the shared instances carry no lastIndex state. */
const COMPILED_ENTRIES = JOB_BRIEF_PROHIBITED_ENTRIES.map((entry, entryIndex) => ({
  entry,
  entryIndex,
  regex: new RegExp(entry.pattern, "gu"),
}));

/** One lexicon hit in one text: the entry identity and the matched surface (normalized, ≤60 chars). */
export interface ProhibitedTextHit {
  readonly entryId: string;
  readonly category: JobBriefProhibitedCategory;
  readonly expression: string;
}

/**
 * The shared scan core: every lexicon match in ONE text, in deterministic
 * order — match position in the `normalizeForIdentity`-normalized text, then
 * lexicon declaration order on ties. `lintJobBrief` folds it per brief field
 * and the org-defaults lint folds it per row, so the two gates share the
 * exact lexicon, patterns, and normalization by construction.
 */
export function scanProhibitedText(raw: string): readonly ProhibitedTextHit[] {
  const text = normalizeForIdentity(raw);
  const hits: Array<{ start: number; entryIndex: number; hit: ProhibitedTextHit }> = [];
  for (const { entry, entryIndex, regex } of COMPILED_ENTRIES) {
    for (const match of text.matchAll(regex)) {
      if (match[0] === "") continue;
      hits.push({
        start: match.index ?? 0,
        entryIndex,
        hit: {
          entryId: entry.id,
          category: entry.category,
          expression: match[0].slice(0, EXPRESSION_MAX),
        },
      });
    }
  }
  hits.sort((a, b) => a.start - b.start || a.entryIndex - b.entryIndex);
  return hits.map((entry) => entry.hit);
}

/**
 * The pure lint fold: every match in every field of the four-field document
 * (all four — no field is exempt, so no smuggling path is
 * left open), in deterministic order — canonical field order
 * (`JOB_BRIEF_FIELDS`), then match position in the normalized text, then
 * lexicon declaration order on ties. Empty array = clean document (all-null
 * and empty documents included). No I/O, no clock, no randomness: the same
 * document always yields the identical violation list.
 */
export function lintJobBrief(brief: JobBrief): readonly JobBriefLintViolation[] {
  const violations: JobBriefLintViolation[] = [];
  for (const field of JOB_BRIEF_FIELDS) {
    const raw = brief[field];
    if (raw === null) continue;
    for (const hit of scanProhibitedText(raw)) {
      violations.push({
        field,
        entryId: hit.entryId,
        category: hit.category,
        expression: hit.expression,
      });
    }
  }
  return violations;
}
