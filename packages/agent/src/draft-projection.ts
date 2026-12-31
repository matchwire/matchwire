import {
  type CandidateProfile,
  formatCertificateEntry,
  formatEducationEntry,
  formatLanguageEntry,
  PROFILE_ENTRY_SEPARATOR,
} from "@matchwire/schema";

/**
 * The bounded (job, profile) projection the draft seams read (`draftInterestNote`, the match card's note
 * under `match-note-draft`, the chat's `conversation-reply-draft`, the web tier's rewrite): a pure function
 * over the canonical {@link CandidateProfile} plus the two caps every posting excerpt and profile summary
 * are cut to before they reach a prompt. No LLM call lives here — this is the input a seam is handed, and
 * fixing it in one place keeps the anti-fabrication judgement (nightly golden lanes) on a stable subject.
 *
 * DB-free on purpose (the `interpretSearchQuery` posture): the caller reads the sources through the ADR-0082
 * choke reads and projects them here; nothing beyond the handed profile is read.
 */

/** Projection caps — the seam input is bounded, whatever the sources hold. */
export const POSTING_EXCERPT_MAX_LENGTH = 2_000;
export const PROFILE_SUMMARY_MAX_LENGTH = 2_000;

/**
 * Whether the whole period that `endDate` names has passed, at the precision it is written in: `2026-12` has
 * not passed until January 2027. An entry that also says `current: true` contradicts itself, so it is not known.
 */
const hasEnded = (
  { endDate, current }: NonNullable<CandidateProfile["work"]>[number],
  now: Date,
): boolean =>
  endDate !== undefined && current !== true && endDate < now.toISOString().slice(0, endDate.length);

/**
 * The current profile → profileSummary projection. Facts only — headline, summary, work history
 * (org/role/summary, and whether the position has ended), skills, and the language / education / certificate
 * lines (the shared `@matchwire/schema` entry formatters, so a scout's question about them can be answered
 * from facts); no contact data, no desired-condition negotiation variables.
 *
 * `locale` affects only the declared language and proficiency level. For example, Japanese
 * `英語: ビジネス会話` means `English: Business`. A profile
 * with no language projects the same bytes in every locale. Each entrance passes the locale it already hands the
 * generator. Nightly jobs use the run locale and interactive drafts use the person's locale.
 *
 * A Work line says "(position ended)" only when the profile proves it. No mark means "not known to have ended",
 * never "current". The dates themselves stay out, because the model would compute years from them.
 */
export function summarizeProfileForDraft(
  profile: CandidateProfile,
  locale: string,
  now: Date = new Date(),
): string {
  const lines: string[] = [];
  if (profile.basics.label !== undefined) lines.push(`Headline: ${profile.basics.label}`);
  if (profile.basics.summary !== undefined) lines.push(`Summary: ${profile.basics.summary}`);
  for (const entry of profile.work ?? []) {
    const summary = entry.summary === undefined ? "" : ` — ${entry.summary}`;
    const ended = hasEnded(entry, now) ? " (position ended)" : "";
    lines.push(`Work: ${entry.position} at ${entry.name}${ended}${summary}`);
  }
  const skills = (profile.skills ?? []).map((skill) => skill.name);
  if (skills.length > 0) lines.push(`Skills: ${skills.join(", ")}`);
  const languages = (profile.languages ?? []).map((entry) => formatLanguageEntry(entry, locale));
  if (languages.length > 0) {
    lines.push(`Languages: ${languages.join(PROFILE_ENTRY_SEPARATOR)}`);
  }
  const education = (profile.education ?? []).map(formatEducationEntry);
  if (education.length > 0) {
    lines.push(`Education: ${education.join(PROFILE_ENTRY_SEPARATOR)}`);
  }
  const certificates = (profile.certificates ?? []).map(formatCertificateEntry);
  if (certificates.length > 0) {
    lines.push(`Certificates: ${certificates.join(PROFILE_ENTRY_SEPARATOR)}`);
  }
  return lines.join("\n").slice(0, PROFILE_SUMMARY_MAX_LENGTH);
}
