import { getCandidateProfile, type OrganizationCandidateProfileRecord } from "@matchwire/db";
import type { ToolContext } from "./tool";

/** The person's own record, in the full arm's shape of the profile record union. */
type FullArmProfileRecord = Extract<OrganizationCandidateProfileRecord, { level: "full" }>;

/**
 * The ONE candidate-profile read this surface has: the person's own agent
 * reading the person's own raw document. Every tool that names a person to
 * read their document or saved conditions is candidate-realm with a
 * required persona binding (ADR-0171), so the caller is always that person.
 * An employer meets candidates only on the lists of people who surfaced in
 * its organization (canon §6, ADR-0134), whose rows carry the consent
 * fold's answer (ADR-0200). The read refuses any credential that is not a
 * candidate's, so a tool that reached it from the employer face would fail
 * rather than serve the raw document. The raw `getCandidateProfile` read
 * appears in THIS module only; the tool modules are source-guarded against
 * calling it directly.
 */
export async function readCandidateProfileForCredential(
  ctx: Pick<ToolContext, "db" | "credential">,
  personId: string,
): Promise<FullArmProfileRecord | null> {
  if (ctx.credential.realm !== "candidate") {
    throw new Error("the candidate-profile read serves the candidate's own connection only");
  }
  const record = await getCandidateProfile(ctx.db, personId);
  if (record === null) return null;
  // The raw document, intent fields included, is a SELF read, which
  // ADR-0117 permits. The shape still fills the union's `intentFields` seat
  // so consumers read one contract.
  const resume = record.resume;
  return {
    level: "full",
    personId: record.personId,
    resume,
    intentFields: {
      ...(resume.mobility !== undefined && { mobility: resume.mobility }),
      ...(resume.sideJobDesire !== undefined && { sideJobDesire: resume.sideJobDesire }),
      ...(resume.availability !== undefined && { availability: resume.availability }),
      ...(resume.openToWork !== undefined && { openToWork: resume.openToWork }),
    },
    version: record.version,
    updatedAt: record.updatedAt,
  };
}
