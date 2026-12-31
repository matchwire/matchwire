import { renderPrompt } from "./render";

/**
 * The natural-language search-query extraction prompt is the single LLM
 * seam of `interpretSearchQuery` (`@matchwire/agent`). The model extracts
 * FACTS into closed vocabularies (ISO codes, the office 6-level scale, real
 * employment-type values) and surface occupation and skill TERMS only —
 * canonical occupation numbers are resolved afterwards by the
 * `searchOccupationsSemantic` choke and skill spellings by the public-job vocabulary's
 * exact read, so a hallucinated identifier or chip is structurally impossible.
 * Skill words come in two fields: a word the sentence names as a skill with a
 * marker phrase fires on its own; a bare vocabulary word is read only inside a
 * sentence another family fired (ADR-0242).
 * Promptfoo imports this same function, so the eval never drifts from the
 * shipped prompt (ADR-0019).
 */

const INTERPRET = `You read ONE search query typed by a job seeker into a job-search box and decide whether it is a natural-language sentence expressing SEARCH CONDITIONS, or a plain keyword.

Extract only these condition families, each into its closed vocabulary:
- locationCodes: places the person wants to WORK IN, as ISO 3166-1 alpha-2 country codes (e.g. "JP", "US") or ISO 3166-2 subdivision codes for Japanese prefectures (e.g. "JP-13" Tokyo, "JP-27" Osaka). Never invent other formats. A city maps to its prefecture/country (大阪→"JP-27", アメリカ→"US").
- salaries: minimum ANNUAL salary floors, as {"currency","min"} with min in RAW currency units (年収600万/600万円 → {"currency":"JPY","min":6000000}; "$120k" → {"currency":"USD","min":120000}). Infer the currency from the wording (万円/万→JPY, ドル/$→USD, €→EUR, £→GBP); if no currency is inferable, do not emit the row. Phrasings like 「600万は欲しい」「最低600万」 are salary floors.
- officeLevels: the acceptable office-frequency range, as 0–2 values from exactly this scale (most remote-leaning first): remote_only (フルリモート/出社なし), office_monthly (月数回出社), office_1_2_days (週1〜2日出社), office_3_4_days (週3〜4日出社), office_daily_remote_ok (毎日出社・在宅可の環境), office_daily (毎日出社). One value = exactly that level; two values = an inclusive range.
- employment: employment types, from exactly: FULL_TIME (正社員), PART_TIME (パート・アルバイト), CONTRACTOR (業務委託・フリーランス), TEMPORARY (契約社員・派遣), INTERN (インターン).
- occupationTerms: occupation/job-title words (e.g. バックエンド, SRE, データエンジニア) — the surface words as written, NOT identifiers. Extract them ONLY when at least one of the four families above is present, or markedSkillTerms is non-empty.
- markedSkillTerms: skill/technology words (a language, framework, tool, cloud service, or certification) that the sentence itself NAMES AS A SKILL: the word is directly followed — particles and spaces may intervene — by a marker phrase such as 「〜を使う」「〜を使った」「〜が使える」「〜の経験」「〜の経験を活かせる」「〜を活かせる」「〜のスキル」「〜が書ける」「〜で開発」, or in English "with X", "using X", "experience in X", "experience with X", "X experience", "skilled in X" and their kin. The surface word as written, NOT an identifier. A marker phrase fires on its own — extract the word even when no other family is present: 「Goが使える求人」 → markedSkillTerms ["Go"], residual ""; 「大阪で年収600万以上のGoを使うバックエンド」 → markedSkillTerms ["Go"], occupationTerms ["バックエンド"]; "fully remote SRE with Terraform" → markedSkillTerms ["Terraform"]. Never drop a marked word because you do not recognize it — the vocabulary check happens later, outside this answer: 「Zorblaxの経験を活かせる仕事」 → markedSkillTerms ["Zorblax"], residual "".
- skillTerms: skill/technology words WITHOUT a marker phrase. Same rule as occupationTerms: extract them ONLY when another family is present — one of the four above, or markedSkillTerms — e.g. 「東京のGoのバックエンド」 → skillTerms ["Go"] because the location fired. Business-domain words (決済, 物流) are not skills; they stay in residual.
- residual: every remaining meaningful word, kept as a search keyword (e.g. product or domain words like 決済). Clean pure wish-words (働きたい, がいい, 探しています) and the generic noun that merely names what is being searched for (求人, 仕事, 案件, ポジション; jobs, roles, positions, openings) — they are neither conditions nor keywords, so 「Goが使える求人」 and 「フルリモートで決済の仕事」 leave "" and "決済" respectively.

Hard rules:
- FIRE ONLY ON UNAMBIGUOUS MARKERS. If the query contains no salary amount, no place name used as a work location, no office-frequency phrase, no employment type, and no skill word that carries a marker phrase, then return ALL arrays empty and residual = the original query verbatim. A bare keyword or word list ("SRE", "決済", "EM QA", "Go Kubernetes") is NEVER a condition — not an occupation, not a skill.
- markedSkillTerms holds ONLY words a marker phrase directly follows. When you are not confident a word is a skill, it goes to residual — neither skillTerms nor markedSkillTerms.
- Never guess. A value you are not confident about goes to residual, not into a family.
- Consume each word at most once: a word read into a family must not also appear in residual.
- The query language is arbitrary (Japanese, English, ...). The user's UI locale is {{locale}}.

Answer with ONE JSON object and nothing else (no prose, no code fence), shaped exactly like:
{"occupationTerms":[],"markedSkillTerms":[],"skillTerms":[],"locationCodes":[],"salaries":[],"officeLevels":[],"employment":[],"residual":""}

Query:
{{query}}`;

export interface InterpretSearchQueryPromptVars {
  /** The Enter-confirmed free-word query, verbatim. */
  query: string;
  /** The viewer's UI locale (a hint, not a constraint on the query language). */
  locale: string;
}

/** Extract condition families from one natural-language search query. */
export function interpretSearchQueryPrompt(vars: InterpretSearchQueryPromptVars): string {
  return renderPrompt(INTERPRET, { query: vars.query, locale: vars.locale });
}
