import { z } from "zod";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Company-name binding fold (ADR-0203 ruling 3): the pure functions
 * bind a name automatically only on a certain match at entry. This is deliberately a
 * THIRD fold — `normalizeForIdentity` keeps interior whitespace (so spacing
 * variants would not match), and the skill-term fold collapses katakana to
 * hiragana (a reading fold ADR-0203 forbids for silent binding) — and it is
 * consumed only where a name is taken AS a company (`@matchwire/db`'s
 * `resolveOrganizationsByName` — the binding side and the job search's
 * company-name lane): candidate search (`searchOrganizations`) keeps its
 * plain ILIKE and never folds.
 *
 * Two levels, split on purpose:
 *
 * - {@link companyNameKey} — NFKC → lowercase → strip all whitespace, legal
 *   form KEPT. The DB backstop's spelling identity
 *   (`mw_company_name_key`): 株式会社X (stock company X) and
 *   有限会社X (limited company X) stay distinct.
 * - {@link companyNameCoreForm} — the key with ONE leading or trailing legal
 *   form token split off into `form`. Core equality narrows the certain-match
 *   candidate set (`mw_company_name_core` is the SQL side); form agreement
 *   finishes the judgement in TypeScript.
 *
 * The SQL twins live in `@matchwire/db` migrations 0173 (key, core) and
 * 0185 (legal form) (the 0075 posture: column side folds in SQL,
 * parameters fold here; parity holds over the documented corpus — exotic
 * whitespace and exotic case mappings the two engines class differently,
 * e.g. ZWNBSP and Turkish İ, are out of scope). The verdict's home splits by
 * side: a BINDING write finishes {@link isCertainCompanyNameMatch} here in
 * TypeScript, so either miss direction leaves a row name-only rather than
 * misbinding; the current-employer DERIVATION completes the same
 * verdict in SQL inside `matchEligibilitySql` — it stores nothing, so a
 * parity miss costs one evaluation's over/under-blocking and self-heals at
 * the next. The db-int TS↔SQL matrix test pins the two verdicts equal over
 * the corpus. Never write a further implementation.
 */

/**
 * The finite, declarative legal-form token table: the five Japanese company
 * forms plus their parenthesized abbreviations, post-NFKC spelling (NFKC
 * maps ㈱ and （株） to (株), the stock company abbreviation). Abbreviations
 * expand to the full form, so (株)X and 株式会社X share the stock company form. English
 * suffixes (Inc. …) are DELIBERATELY absent — ADR-0203 ruling 3 accepts those
 * misses until observed reality asks (they stay name-only rows for the
 * suggestion lane).
 */
const LEGAL_FORM_TOKENS: ReadonlyArray<{ readonly token: string; readonly form: string }> = [
  { token: "株式会社", form: "株式会社" },
  { token: "有限会社", form: "有限会社" },
  { token: "合同会社", form: "合同会社" },
  { token: "合資会社", form: "合資会社" },
  { token: "合名会社", form: "合名会社" },
  { token: "(株)", form: "株式会社" },
  { token: "(有)", form: "有限会社" },
  { token: "(同)", form: "合同会社" },
  { token: "(資)", form: "合資会社" },
  { token: "(名)", form: "合名会社" },
];

/**
 * Spelling identity for company names: NFKC → lowercase → all whitespace
 * removed, legal-form token INCLUDED. SQL twin: `mw_company_name_key`.
 */
export function companyNameKey(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

export interface CompanyNameCoreForm {
  /** The key with one legal-form token removed — "" when the name was only a legal form. */
  core: string;
  /** The canonical full legal form the name carried, or null when it carried none. */
  form: string | null;
}

/**
 * Split a {@link companyNameKey} into core + legal form: exactly ONE token is
 * taken, first a prefix if present, otherwise a suffix — so the
 * position never enters the comparison. SQL twin of the CORE half:
 * `mw_company_name_core` (same leading-first order).
 */
export function companyNameCoreForm(key: string): CompanyNameCoreForm {
  for (const { token, form } of LEGAL_FORM_TOKENS) {
    if (key.startsWith(token)) return { core: key.slice(token.length), form };
  }
  for (const { token, form } of LEGAL_FORM_TOKENS) {
    if (key.endsWith(token)) return { core: key.slice(0, key.length - token.length), form };
  }
  return { core: key, form: null };
}

/**
 * Certain match (ADR-0203 ruling 3): cores equal and non-empty, and the legal forms
 * do not disagree — at least one side carries none, or both carry the same.
 * Position never matters. A stock company and a limited company with
 * the same core disagree. A name with only a legal form (empty core)
 * matches nothing. No kana reading, no substring, no other fold — anything
 * less than certain stays unbound for the suggestion lane.
 */
export function isCertainCompanyNameMatch(a: string, b: string): boolean {
  const left = companyNameCoreForm(companyNameKey(a));
  const right = companyNameCoreForm(companyNameKey(b));
  const hasUnmatchedCores = left.core === "" || right.core === "" || left.core !== right.core;
  if (hasUnmatchedCores) return false;
  return left.form === null || right.form === null || left.form === right.form;
}

/**
 * The shortest core a lexical containment may rest on: a
 * one-character core is contained by nearly every name and says nothing.
 */
export const NEAR_COMPANY_NAME_MIN_CORE_LENGTH = 2;

/**
 * Near match (the suggestion lane's threshold, never a binding): the
 * two cores are equal and non-empty with the legal forms free to DISAGREE
 * (stock company X and limited company X are near), or one core lexically contains the
 * other — either direction — with the shorter core at least
 * {@link NEAR_COMPANY_NAME_MIN_CORE_LENGTH} characters long. Every certain
 * match is near; a kana reading difference is still no match. A near hit
 * is shown to the person and binds only on their explicit confirmation, which
 * is why this threshold may be looser than {@link isCertainCompanyNameMatch}
 * without touching ADR-0203 ruling 3. SQL twin of the narrowing: the
 * `mw_company_name_core` equality plus `position` containment in
 * `@matchwire/db`'s `listNearOrganizationsByName`; this function finishes
 * the verdict there, so a fold disagreement drops a hit rather than
 * inventing one.
 */
export function isNearCompanyNameMatch(a: string, b: string): boolean {
  const left = companyNameCoreForm(companyNameKey(a)).core;
  const right = companyNameCoreForm(companyNameKey(b)).core;
  if (left === "" || right === "") return false;
  if (left === right) return true;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  return [...shorter].length >= NEAR_COMPANY_NAME_MIN_CORE_LENGTH && longer.includes(shorter);
}

/**
 * Boundary gate for a person's typed company name (the name arm of the
 * refusal add): non-empty after trimming, bounded to the ADR-0153
 * SHORT tier — the one-line-names tier the organization's own name rides at
 * its bounded write boundary.
 */
export const companyNameInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(STRING_SHORT_MAX_LENGTH)
  .describe("A company name in the person's own words — non-empty after trimming.");
