import { z } from "zod";
import { en } from "./locales/en";
import { ja } from "./locales/ja";
import { zhHans } from "./locales/zh-Hans";
import { zhHant } from "./locales/zh-Hant";
import { DEFAULT_LOCALE, type SupportedLocale, supportedLocaleSchema } from "./person-settings";

/**
 * The person's own instructions for how matchwire drafts the note to a
 * company (ADR-0235 §4, D-087): a closed vocabulary of MOMENTS — the two
 * situations a note is written in — with one default instruction per moment
 * and per product locale. The person rewrites the instruction on the settings
 * tab for drafting instructions or over MCP; a stored row is an explicit override of the
 * default (the `NOTIFICATION_PREFERENCE_DEFAULTS` posture), so absence means
 * the default and a later change to the default reaches everyone who never
 * rewrote it. The approved Japanese text lives in
 * `docs/design/drafting-defaults.ja.json`. The other locales say the same thing.
 *
 * The defaults live here — beside the vocabulary and the other person-setting
 * defaults — rather than in `@matchwire/prompts`, because the persistence
 * seam that folds a row over its default (`@matchwire/db`) and the generator
 * that weaves the instruction into its prompt (`@matchwire/agent`) both read
 * `@matchwire/schema` already, and neither should grow an edge to the other.
 */

/**
 * `match` = answering a job that arrived on a match card;
 * `outreach` = reaching out to a job the person found.
 */
export const DRAFTING_MOMENTS = ["match", "outreach"] as const;
export const draftingMomentSchema = z.enum(DRAFTING_MOMENTS);
export type DraftingMoment = z.infer<typeof draftingMomentSchema>;

/** The instruction's ceiling — a way of writing, never the note itself. */
export const DRAFTING_INSTRUCTION_MAX_LENGTH = 1_000;

/**
 * A stored instruction: trimmed, never empty (there is no "draft without an
 * instruction" — the default stands in for an absent row), bounded.
 */
export const draftingInstructionTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(DRAFTING_INSTRUCTION_MAX_LENGTH);

export const DEFAULT_DRAFTING_INSTRUCTIONS: Readonly<
  Record<DraftingMoment, Readonly<Record<SupportedLocale, string>>>
> = {
  match: {
    ja: ja.draftingInstructions.match,
    en: en.draftingInstructions.match,
    "zh-Hans": zhHans.draftingInstructions.match,
    "zh-Hant": zhHant.draftingInstructions.match,
  },
  outreach: {
    ja: ja.draftingInstructions.outreach,
    en: en.draftingInstructions.outreach,
    "zh-Hans": zhHans.draftingInstructions.outreach,
    "zh-Hant": zhHant.draftingInstructions.outreach,
  },
};

/** The default instruction for a moment in a locale; a locale outside the vocabulary reads the fallback locale's. */
export function defaultDraftingInstruction(moment: DraftingMoment, locale: string): string {
  const parsed = supportedLocaleSchema.safeParse(locale);
  return DEFAULT_DRAFTING_INSTRUCTIONS[moment][parsed.success ? parsed.data : DEFAULT_LOCALE];
}
