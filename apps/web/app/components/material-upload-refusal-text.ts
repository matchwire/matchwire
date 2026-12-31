import type { TFunction } from "i18next";
import type { AnswerFileRefusal } from "../import-tray.server";

/**
 * The sentence that says why a file sent from a decision card was not
 * registered, for the refusal toast's second line — the import's own words,
 * one per reason. Undefined when no sentence fits the card: a failed store
 * (the shelf's sentence for it speaks of a row, and the card has none), a
 * code this build does not know, or an answer from a server that states none.
 * Kept out of `decision-refusal-text.ts`: that module rides every page's
 * first script, and these catalogs are not part of the entrance.
 */
export function materialUploadRefusalText(
  t: TFunction,
  uploadRefusal: AnswerFileRefusal | undefined,
): string | undefined {
  switch (uploadRefusal) {
    case "unsupported_format":
      return t("import:errorCode.unsupported_format");
    case "content_too_large":
      return t("import:errorCode.content_too_large");
    case "no_extractable_content":
      return t("import:errorCode.no_extractable_content");
    case "invalid_json_resume":
      return t("import:errorCode.invalid_json_resume");
    case "rate_limited":
      return t("profile:import.formError.rate_limited");
    default:
      return undefined;
  }
}
