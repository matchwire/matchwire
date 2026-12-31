/**
 * Person name contracts (ADR-0188). `persons.name` is the ONE canonical
 * display name every reader and contract consumes, and every product
 * surface that collects a name — the staff account tab and the candidate
 * profile alike — collects that one free-form string and parses it through
 * `personDisplayNameSchema`. The composition helper exists for the EE
 * side's directory intake, which composes a display name for an identity
 * provider that sends a family name and a given name but no display name.
 */

import { z } from "zod";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * The display name every entry surface parses at its boundary: leading and
 * trailing whitespace dropped, any run of whitespace folded to ONE U+0020
 * (the composition helper's own normalization), at least one character,
 * and bounded by the short-string ceiling. The web action and the profile
 * choke read this same contract, so the two never disagree on the ceiling.
 */
export const personDisplayNameSchema = z
  .string()
  .trim()
  .max(STRING_SHORT_MAX_LENGTH)
  .transform((value) => value.replace(/\s+/g, " "))
  .pipe(z.string().min(1).max(STRING_SHORT_MAX_LENGTH));

function nonEmpty(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim().replace(/\s+/g, " ");
  return trimmed === "" ? null : trimmed;
}

/**
 * Compose the display name: an explicit display name wins; otherwise the
 * non-empty parts in family → given order joined by ONE U+0020; otherwise
 * `null`. Family-first is the single word order for every caller (entry
 * surfaces and the EE side's intake alike); locale-dependent ordering is
 * deliberately not modeled — the composed string is what `persons.name` stores.
 */
export function composePersonDisplayName(input: {
  displayName?: string | null;
  familyName?: string | null;
  givenName?: string | null;
}): string | null {
  const display = nonEmpty(input.displayName);
  if (display !== null) return display;
  const parts = [nonEmpty(input.familyName), nonEmpty(input.givenName)].filter(
    (part): part is string => part !== null,
  );
  return parts.length === 0 ? null : parts.join(" ");
}
