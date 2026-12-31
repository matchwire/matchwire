import { normalizeForIdentity, sameIdentityText } from "./candidate-conflicts";
import {
  JOB_BRIEF_IMPORT_ENTRY_KEYS,
  JOB_IMPORT_ENTRY_KEYS,
  type JobImportSourceInput,
  jobImportQuestionEntryKey,
} from "./employer-import";
import type { JobBrief } from "./job-brief";
import { type JobBriefLintViolation, lintJobBrief } from "./job-brief-lint";

/**
 * Job-face import review: the pure fold that turns "current posting + brief +
 * drafted fragments" into a preview with four sections: public facts (for
 * empty posting fields), private brief suggestions (fill or append),
 * open questions, and potential conflicts (fields whose
 * current value substantively differs). `computeCompanyImportReview`'s sibling.
 *
 * Nothing is written here: public facts fill the client form (the posting save
 * button stays the only posting write), brief materials and questions apply
 * server-side through the `saveJobBrief` choke, and a conflict writes NOTHING
 * until the human picks a side.
 *
 * Dedupe discipline: an entry substantively equal to the current value is
 * hidden without claiming its key; the FIRST source to stand a visible entry
 * claims the key and later sources' candidates stay hidden until that entry
 * is resolved — then the next source's candidate surfaces, re-judged against
 * the then-current document (an applied description turns a successor
 * candidate into a conflict, never a silent overwrite). Brief-side current vs
 * import is NEVER a conflict: free text is additive (append), because
 * same/different is not machine-decidable for prose — in-material
 * contradictions are the extractor's `openQuestions`, and comparing public and private salaries
 * belongs to the save-time guide.
 */

/** The current documents the candidates are judged against. */
export interface JobImportReviewCurrent {
  posting: {
    description: string;
    /** The editor's two skill lanes (`skillRequirements` split by necessity). */
    skillsRequired: readonly string[];
    skillsPreferred: readonly string[];
  };
  /** The private brief's four extractable fields; null = no brief yet. */
  brief: {
    meetCriteria: string | null;
    declineCriteria: string | null;
    salaryLatitude: string | null;
    talkingPoints: string | null;
  } | null;
}

export type JobBriefImportField = keyof typeof JOB_BRIEF_IMPORT_ENTRY_KEYS;

interface JobImportEntryBase {
  entryKey: string;
  sourceId: string;
  sourceLabel: string;
}

/** Public fact: a posting-field candidate whose current field is empty. */
export type JobImportPublicFact = JobImportEntryBase &
  (
    | { field: "description"; value: string }
    | { field: "skillsRequired" | "skillsPreferred"; value: string[] }
  );

/** Private brief suggestion — fill an empty field or append to a filled one. */
export interface JobImportBriefMaterial extends JobImportEntryBase {
  field: JobBriefImportField;
  value: string;
  mode: "fill" | "append";
  /**
   * Present when the CANDIDATE VALUE matches the prohibited-criteria lexicon
   * (ADR-0146): the preview disables apply and offers exclusion only. A
   * courtesy annotation — enforcement is always the `saveJobBrief` choke,
   * which lints the merged document (so a clean candidate over a
   * contaminated current value still refuses at apply).
   */
  prohibited?: readonly JobBriefLintViolation[];
}

/** Open question: a question the material leaves unanswered (or contradicts in itself). */
export interface JobImportOpenQuestion extends JobImportEntryBase {
  text: string;
  /** Same annotation as {@link JobImportBriefMaterial.prohibited} — a question applies onto `meetCriteria`. */
  prohibited?: readonly JobBriefLintViolation[];
}

/** Conflict: current posting value vs suggestion — neither is written until the human picks. */
export type JobImportConflict = JobImportEntryBase &
  (
    | { field: "description"; currentValue: string; draftValue: string }
    | { field: "skillsRequired" | "skillsPreferred"; currentValue: string[]; draftValue: string[] }
  );

export interface JobImportReview {
  publicFacts: JobImportPublicFact[];
  briefMaterials: JobImportBriefMaterial[];
  openQuestions: JobImportOpenQuestion[];
  conflicts: JobImportConflict[];
  /** The four section headings' counts. */
  summary: {
    publicFacts: number;
    briefMaterials: number;
    openQuestions: number;
    conflicts: number;
  };
}

const EMPTY_BRIEF_FOR_LINT: JobBrief = {
  meetCriteria: null,
  declineCriteria: null,
  salaryLatitude: null,
  talkingPoints: null,
};

/** Lint ONE candidate value as if it were the target field's whole content (an open question lands on `meetCriteria`). */
function candidateProhibitions(
  field: JobBriefImportField | "meetCriteria",
  value: string,
): readonly JobBriefLintViolation[] {
  return lintJobBrief({ ...EMPTY_BRIEF_FOR_LINT, [field]: value });
}

/** Substantive lane equality: same normalized item set, order-insensitive. */
function sameLane(a: readonly string[], b: readonly string[]): boolean {
  const normalize = (lane: readonly string[]) =>
    [...new Set(lane.map(normalizeForIdentity))].sort();
  const left = normalize(a);
  const right = normalize(b);
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/** Classify every unresolved draft entry into the four quadrants. */
export function computeJobImportReview(
  current: JobImportReviewCurrent,
  sources: readonly JobImportSourceInput[],
): JobImportReview {
  const publicFacts: JobImportPublicFact[] = [];
  const briefMaterials: JobImportBriefMaterial[] = [];
  const openQuestions: JobImportOpenQuestion[] = [];
  const conflicts: JobImportConflict[] = [];
  const claimedKeys = new Set<string>();

  for (const source of sources) {
    const base = (entryKey: string) => ({
      entryKey,
      sourceId: source.sourceId,
      sourceLabel: source.label,
    });
    /** Resolved and later-source candidates stay hidden; visible entries claim. */
    const standing = (entryKey: string): boolean =>
      source.resolved?.[entryKey] === undefined && !claimedKeys.has(entryKey);

    // 1. Posting description: empty current → public fact; equal → hidden;
    //    different → conflict.
    const description = source.fragment.description;
    if (description !== undefined && standing(JOB_IMPORT_ENTRY_KEYS.description)) {
      const entryKey = JOB_IMPORT_ENTRY_KEYS.description;
      const currentValue = current.posting.description.trim();
      if (currentValue === "") {
        claimedKeys.add(entryKey);
        publicFacts.push({ ...base(entryKey), field: "description", value: description });
      } else if (!sameIdentityText(currentValue, description)) {
        claimedKeys.add(entryKey);
        conflicts.push({
          ...base(entryKey),
          field: "description",
          currentValue: current.posting.description,
          draftValue: description,
        });
      }
    }

    // 2. The two skill lanes — the same judgment over normalized item sets.
    for (const field of ["skillsRequired", "skillsPreferred"] as const) {
      const lane = source.fragment[field];
      const entryKey = JOB_IMPORT_ENTRY_KEYS[field];
      if (lane === undefined || !standing(entryKey)) continue;
      const currentLane = current.posting[field];
      if (currentLane.length === 0) {
        claimedKeys.add(entryKey);
        publicFacts.push({ ...base(entryKey), field, value: lane });
      } else if (!sameLane(currentLane, lane)) {
        claimedKeys.add(entryKey);
        conflicts.push({
          ...base(entryKey),
          field,
          currentValue: [...currentLane],
          draftValue: lane,
        });
      }
    }

    // 3. Private-brief candidates: never a conflict — fill or append.
    for (const field of Object.keys(JOB_BRIEF_IMPORT_ENTRY_KEYS) as JobBriefImportField[]) {
      const value = source.fragment[field];
      const entryKey = JOB_BRIEF_IMPORT_ENTRY_KEYS[field];
      if (value === undefined || !standing(entryKey)) continue;
      const currentValue = current.brief?.[field]?.trim() ?? "";
      if (currentValue !== "" && sameIdentityText(currentValue, value)) continue;
      claimedKeys.add(entryKey);
      const prohibited = candidateProhibitions(field, value);
      briefMaterials.push({
        ...base(entryKey),
        field,
        value,
        mode: currentValue === "" ? "fill" : "append",
        ...(prohibited.length > 0 ? { prohibited } : {}),
      });
    }

    // 4. Open questions: keyed by normalized text — the same question from a
    //    second source stays hidden while the first stands.
    for (const text of source.fragment.openQuestions ?? []) {
      const entryKey = jobImportQuestionEntryKey(text);
      if (!standing(entryKey)) continue;
      claimedKeys.add(entryKey);
      const prohibited = candidateProhibitions("meetCriteria", text);
      openQuestions.push({
        ...base(entryKey),
        text,
        ...(prohibited.length > 0 ? { prohibited } : {}),
      });
    }
  }

  return {
    publicFacts,
    briefMaterials,
    openQuestions,
    conflicts,
    summary: {
      publicFacts: publicFacts.length,
      briefMaterials: briefMaterials.length,
      openQuestions: openQuestions.length,
      conflicts: conflicts.length,
    },
  };
}
