import {
  COMMON_LANGUAGE_CODES,
  LANGUAGE_CODES,
  LANGUAGE_NAME_ALIASES,
  LANGUAGE_NAME_EN,
  type LanguageCode,
  languageName,
  normalizeSkillTerm,
} from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { TermCombobox, type TermComboboxHit } from "./term-combobox";

/**
 * Single-select combobox over the closed language vocabulary (ADR-0174).
 * The vocabulary is small, static, and needs no authorization, so search is
 * a CLIENT-side match over the generated display-name catalog (ADR-0152),
 * the English names, and the curated alias table — no resource route
 * (`TermCombobox`'s `searchRows` seam; contrast occupations = ESCO, a DB
 * table behind `/api/occupations`). Matching folds both sides through
 * `normalizeSkillTerm`. Japanese queries for Traditional Chinese (繁体字), Taiwan (台湾),
 * or Mandarin (マンダリン or 普通話) find `zh`. 台湾 also finds `nan` (Taiwanese Hokkien). An alias may
 * belong to several codes for search. An empty input browses the common
 * codes (en/ja/zh/ko) pinned in display order. Closed vocabulary — no
 * create row by construction.
 */

const MAX_ROWS = 12;

/** Match quality: exact fold > prefix > substring; zero = no match. */
function matchScore(query: string, texts: readonly string[]): number {
  let best = 0;
  for (const text of texts) {
    const folded = normalizeSkillTerm(text);
    if (folded === "") continue;
    const score =
      folded === query ? 3 : folded.startsWith(query) ? 2 : folded.includes(query) ? 1 : 0;
    if (score > best) best = score;
  }
  return best;
}

export interface LanguageComboboxProps {
  /** Controlled input text (the display name being typed / settled). */
  value: string;
  onValueChange: (next: string) => void;
  /** A completed selection: the vocabulary code plus its display label. */
  onPick: (code: LanguageCode, label: string) => void;
  invalid?: boolean;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
  "aria-describedby"?: string;
  inputClassName?: string;
  "data-testid"?: string;
}

export function LanguageCombobox({
  value,
  onValueChange,
  onPick,
  invalid,
  disabled,
  id,
  ariaLabel,
  "aria-describedby": ariaDescribedBy,
  inputClassName,
  "data-testid": testId,
}: LanguageComboboxProps) {
  const { t, i18n } = useTranslation("languages");
  // The locale-appropriate name comes from the schema's ONE language-name table — the
  // same table the fit-report and assessment materials read, so the word chosen here is the word
  // a company later reads beside its tier.
  const labelOf = (code: LanguageCode): string => languageName(code, i18n.language);
  const hitOf = (code: LanguageCode): TermComboboxHit => {
    const label = labelOf(code);
    const english = LANGUAGE_NAME_EN[code];
    return {
      id: code,
      label,
      sublabel: english === label ? undefined : english,
      matchTexts: [label, english, code, ...(LANGUAGE_NAME_ALIASES[code] ?? [])],
    };
  };
  const commonIndex = (code: LanguageCode): number => {
    const index = (COMMON_LANGUAGE_CODES as readonly LanguageCode[]).indexOf(code);
    return index === -1 ? COMMON_LANGUAGE_CODES.length : index;
  };
  const searchRows = (query: string): TermComboboxHit[] => {
    const folded = normalizeSkillTerm(query);
    if (folded === "") return [];
    return LANGUAGE_CODES.map((code) => {
      const hit = hitOf(code);
      return { hit, code, score: matchScore(folded, hit.matchTexts) };
    })
      .filter((row) => row.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          commonIndex(a.code) - commonIndex(b.code) ||
          a.hit.label.localeCompare(b.hit.label),
      )
      .slice(0, MAX_ROWS)
      .map((row) => row.hit);
  };
  return (
    <TermCombobox
      mode="single"
      value={value}
      onValueChange={onValueChange}
      searchRows={searchRows}
      normalizeTerm={normalizeSkillTerm}
      onPick={(hit) => onPick(hit.id as LanguageCode, hit.label)}
      idleRows={COMMON_LANGUAGE_CODES.map(hitOf)}
      idleNote={t("combobox.idleNote")}
      emptyNote={t("combobox.noMatches")}
      invalid={invalid}
      disabled={disabled}
      id={id}
      ariaLabel={ariaLabel}
      aria-describedby={ariaDescribedBy}
      inputClassName={inputClassName}
      data-testid={testId}
    />
  );
}
