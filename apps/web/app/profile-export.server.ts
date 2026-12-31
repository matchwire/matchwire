import { getDb, getPersonLocale } from "@matchwire/db";
import { type CandidateProfile, type SupportedLocale, toJsonResume } from "@matchwire/schema";
import { withDesiredOccupationNames } from "./occupation-names.server";

/**
 * The person's own JSON Resume export, rendered ONCE for both doors
 * (`/profile/export` and the zip's `resume.json` in `/profile/export/archive`,
 * which stays byte-identical to the plain route by construction: both serve
 * this string). The stored document keeps occupation references as numbers
 * (ADR-0237), so the export fills each `desiredOccupations` entry's `name`
 * through the web's one occupation-name door (`withDesiredOccupationNames`)
 * in the person's SAVED locale (`persons.locale`, the language their
 * notification mail and their own agent read in); the request's language is
 * the fallback only for a stored value outside the vocabulary. A number the
 * vocabulary does not know follows the same display rule as every page (the
 * stored name, else the number itself). The round-trip is defined on the
 * stored document (ADR-0065): importing this export and passing the save
 * choke's strip (`withOccupationNumbersOnly`) returns the stored profile.
 * The auth-session email rides as the one boundary-only projection.
 */
export async function renderProfileExport(input: {
  personId: string;
  resume: CandidateProfile;
  email: string;
  requestLocale: SupportedLocale;
}): Promise<string> {
  const locale =
    (await getPersonLocale(getDb(), { personId: input.personId })) ?? input.requestLocale;
  const filled = await withDesiredOccupationNames(locale, input.resume);
  return `${JSON.stringify(toJsonResume(filled, { email: input.email }), null, 2)}\n`;
}
