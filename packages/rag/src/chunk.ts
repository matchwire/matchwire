import {
  type CandidateProfile,
  englishLanguageName,
  formatCertificateEntry,
  formatEducationEntry,
  type JobPosting,
  listedSkillNames,
  resolveLanguageTier,
} from "@matchwire/schema";
import { splitText, type SplitOptions } from "./split";
import type { Chunk, ChunkSource } from "./types";

function sectionChunks(
  source: ChunkSource,
  section: string,
  text: string,
  options?: SplitOptions,
): Chunk[] {
  return splitText(text, options).map((piece, index) => ({
    text: piece,
    metadata: { source, section, index },
  }));
}

/**
 * Each section that makes a profile eligible for matching must emit a chunk under the
 * same section ID. Other sections can improve retrieval without making a profile
 * eligible. Reuse the material formatters so entries read consistently, but expand
 * language codes for BM25 because a code such as `en` provides little search vocabulary.
 */
export function chunkResume(resume: CandidateProfile, options?: SplitOptions): Chunk[] {
  const chunks: Chunk[] = [];
  const { basics, work, skills, education, certificates, languages } = resume;

  const header = [basics.name, basics.label].filter(Boolean).join(" — ");
  chunks.push(...sectionChunks("resume", "basics", header));
  if (basics.summary) {
    chunks.push(...sectionChunks("resume", "summary", basics.summary, options));
  }

  for (const entry of work ?? []) {
    const text = [`${entry.position} @ ${entry.name}`, entry.summary, ...(entry.highlights ?? [])]
      .filter(Boolean)
      .join("\n");
    chunks.push(...sectionChunks("resume", "work", text, options));
  }

  const skillText = (skills ?? [])
    .map((skill) => [skill.name, ...(skill.keywords ?? [])].join(": "))
    .join("\n");
  if (skillText) {
    chunks.push(...sectionChunks("resume", "skills", skillText, options));
  }

  // The work style — one entry, one chunk: editing one enrollment re-embeds
  // only that entry under the differential re-index.
  for (const entry of education ?? []) {
    chunks.push(...sectionChunks("resume", "education", formatEducationEntry(entry), options));
  }

  // The skills style — one chunk for the whole section; absent when empty.
  const certificateText = (certificates ?? []).map(formatCertificateEntry).join("\n");
  if (certificateText) {
    chunks.push(...sectionChunks("resume", "certificates", certificateText, options));
  }

  const languageText = (languages ?? [])
    .map((entry) => {
      const name = englishLanguageName(entry.language);
      const tier = resolveLanguageTier(entry);
      return tier === undefined ? name : `${name}: ${tier}`;
    })
    .join("\n");
  if (languageText) {
    chunks.push(...sectionChunks("resume", "languages", languageText, options));
  }

  return chunks;
}

/** Section-aware chunks for a canonical job posting (title, description, skills). */
export function chunkJob(posting: JobPosting, options?: SplitOptions): Chunk[] {
  const chunks: Chunk[] = [];

  chunks.push(
    ...sectionChunks("job", "title", `${posting.title} @ ${posting.hiringOrganization.name}`),
  );
  chunks.push(...sectionChunks("job", "description", posting.description, options));
  const skills = [...new Set(listedSkillNames(posting))];
  chunks.push(...sectionChunks("job", "skills", skills.join("\n"), options));

  return chunks;
}
