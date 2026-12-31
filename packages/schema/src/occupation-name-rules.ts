import type { OccupationDisplayNames } from "./occupation";

/**
 * The deterministic tail of the nightly occupation tidy (ADR-0237
 * Decision 4): after the model has written four display names, these pure
 * rules close the rare spelling slips the audit measured (one Japanese name
 * in 229 carrying a space, none in the other languages) without a second
 * model call. The regexes are the same literals the `normalize_occupations`
 * eval lane asserts against, so the unit tests here and the live lane pin
 * one spelling of the ESCO-style rules:
 *
 * - English: single ASCII spaces, no leading or trailing space, and no
 *   Title-Case word — ESCO writes "software developer", "ICT security
 *   specialist"; acronyms (IT, SRE, HR) and camel-cased terms (DevOps, IoT)
 *   keep their capitals, so the tidy never lowercases anything.
 * - Japanese and both Chinese scripts: no whitespace at all (U+3000
 *   included) and no half-width parentheses — a qualifier sits in full-width
 *   （）.
 *
 * Pure and idempotent: `tidyOccupationNames(tidyOccupationNames(x))` equals
 * `tidyOccupationNames(x)`, and the output of the CJK tidy always satisfies
 * {@link OCCUPATION_NAME_PATTERN_CJK} (an empty result aside).
 */

/** Any run of Unicode whitespace — `\s` covers U+3000 and the no-break spaces. */
const WHITESPACE_RUN = /\s+/g;

/** English: trim, and fold every whitespace run to one ASCII space. Capitals are left alone. */
export function tidyOccupationNameEn(name: string): string {
  return name.trim().replace(WHITESPACE_RUN, " ");
}

/** Japanese / Chinese: delete every whitespace character and widen half-width parentheses. */
export function tidyOccupationNameCjk(name: string): string {
  return name.replace(WHITESPACE_RUN, "").replaceAll("(", "（").replaceAll(")", "）");
}

/** The four display names through their language's rule. */
export function tidyOccupationNames(names: OccupationDisplayNames): OccupationDisplayNames {
  return {
    en: tidyOccupationNameEn(names.en),
    ja: tidyOccupationNameCjk(names.ja),
    zhHans: tidyOccupationNameCjk(names.zhHans),
    zhHant: tidyOccupationNameCjk(names.zhHant),
  };
}

/**
 * The English display-name rule: printable ASCII words separated by single
 * spaces, and no word in Title Case (one capital followed by two or more
 * lowercase letters, bounded by spaces or the ends). "IT support technician",
 * "cloud DevOps engineer" and "SRE" pass; "Software Engineer",
 * "software  engineer" and " sre" fail.
 */
export const OCCUPATION_NAME_PATTERN_EN = /^(?!.*(?:^| )[A-Z][a-z]{2,}(?: |$))[!-~]+(?: [!-~]+)*$/;

/** The Japanese / Chinese display-name rule: no whitespace, no half-width parentheses. */
export const OCCUPATION_NAME_PATTERN_CJK = /^[^\s()]+$/;
