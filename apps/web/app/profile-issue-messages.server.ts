import {
  BASICS_NAME_REQUIRED_MESSAGE,
  BASICS_SUMMARY_MAX_LENGTH,
  CANDIDATE_PROFILE_STRING_LIMITS,
  CERTIFICATE_FOLD_DUPLICATE_MESSAGE,
  PERIOD_COMPLETION_MESSAGE,
  SKILL_FOLD_DUPLICATE_MESSAGE,
  stringLimitForPath,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import {
  PROFILE_BLANK_REJECTING_FIELD_KEYS,
  PROFILE_REQUIRED_FIELD_KEYS,
  type ProfileFieldSection,
} from "./profile-required-fields";

/**
 * Maps contract issues to translated field errors so no raw Zod English
 * reaches the UI. Classification is PATH-driven with one machine-readable
 * refinement: a `custom`-coded issue on a path ruled by the write-boundary
 * table is a length ceiling (ADR-0153). Everything else stays path-only —
 * prune() turns an emptied required field into either a missing key or a
 * whitespace regex violation, and both must land on the same required copy.
 */
export function translateProfileIssues(
  t: TFunction,
  issues: ReadonlyArray<{ path: string; message: string; code?: string }>,
): Array<{ path: string; message: string }> {
  return issues.map(({ path, message, code }) => ({
    path,
    message: issueMessageOf(t, path, message, code),
  }));
}

function issueMessageOf(
  t: TFunction,
  path: string,
  message: string,
  code: string | undefined,
): string {
  // The write boundary's only basics.summary issue is the length ceiling, so
  // the path alone selects the dedicated copy.
  if (path === "basics.summary") {
    return t("profile:editor.error.summaryLength", { max: BASICS_SUMMARY_MAX_LENGTH });
  }
  // The transport keeps only path, code and message. Use the stable validation messages
  // to distinguish duplicate skill or certificate names from other custom issues.
  const isRefinementIssue = code === "custom";
  if (isRefinementIssue && message === SKILL_FOLD_DUPLICATE_MESSAGE) {
    return t("profile:editor.error.duplicateSkill");
  }
  if (isRefinementIssue && message === CERTIFICATE_FOLD_DUPLICATE_MESSAGE) {
    return t("profile:editor.error.duplicateCertificate");
  }
  // The write-boundary period-completion rule: the issue sits on
  // the entry path (`work.0`), so only its stable message discriminates it.
  if (isRefinementIssue && message === PERIOD_COMPLETION_MESSAGE) {
    return t("profile:editor.error.periodIncomplete");
  }
  // The stored-name erase refusal (a basics
  // write cannot drop a STORED name) sits on a ruled path, so its stable
  // message must pre-empt the length-ceiling classification. The copy names
  // the field; the only flow that can reach it is the /profile editor
  // clearing a saved name (every other basics writer re-sends the stored
  // basics, name included).
  if (isRefinementIssue && message === BASICS_NAME_REQUIRED_MESSAGE) {
    return t("profile:editor.error.nameRequired");
  }
  // Ceilings pre-empt the required lookup: an over-ceiling required field
  // (e.g. a work name) must read as too long, not as missing.
  if (isRefinementIssue) {
    const ceiling = stringLimitForPath(CANDIDATE_PROFILE_STRING_LIMITS, path);
    if (ceiling !== undefined) {
      return t("profile:editor.error.length", { max: ceiling });
    }
  }
  const segments = path.split(".");
  const section = segments[0];
  const key = segments[segments.length - 1];
  if (key === "url") return t("profile:editor.links.invalid");
  const requiredKeys =
    section !== undefined && Object.hasOwn(PROFILE_REQUIRED_FIELD_KEYS, section)
      ? PROFILE_REQUIRED_FIELD_KEYS[section as ProfileFieldSection]
      : undefined;
  if (key && requiredKeys?.includes(key)) {
    return t("profile:editor.error.required");
  }
  // An optional text field that still rejects a blank value (basics.name): prune() drops it when
  // emptied, so an issue here means the caller
  // sent whitespace — the same "fill this in" nudge a required field gets.
  const blankRejectingKeys =
    section !== undefined && Object.hasOwn(PROFILE_BLANK_REJECTING_FIELD_KEYS, section)
      ? PROFILE_BLANK_REJECTING_FIELD_KEYS[section as ProfileFieldSection]
      : undefined;
  if (key && blankRejectingKeys?.includes(key)) {
    return t("profile:editor.error.required");
  }
  return t("profile:editor.error.invalid");
}
