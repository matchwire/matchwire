import { normalizeForIdentity } from "./candidate-conflicts";
import type { CompanyFact, CompanyLink, CompanyProfile } from "./company-profile";
import { companyProfileSchema } from "./company-profile";
import {
  COMPANY_IMPORT_INTRO_KEY,
  type CompanyImportFragment,
  companyFactEntryKey,
  companyLinkEntryKey,
} from "./employer-import";
import type { ImportDraftResolution } from "./import-source";
import { COMPANY_PROFILE_VERSION } from "./version";

/**
 * Company-face import review: the pure functions that turn "current company profile + drafted fragments" into
 * ONE review — new entries, silent duplicates, and item-level fact conflicts whose default is always current
 * value — and fold a human's selections back into a canonical profile.
 *
 * The confirmed profile is never changed implicitly: a non-empty intro makes incoming intros neither stand nor
 * count; a known link URL never stands; a fact with the same normalized label and a DIFFERENT value stands as a
 * conflict the reviewer must decide (default = current). `summary` is the completion banner's single source of
 * numbers, counting conflicts separately from drafts.
 */

/** One drafted source entering the review, with its consumption record. */
export interface CompanyImportReviewSourceInput {
  sourceId: string;
  /** Display attribution (file name / URL) — rides into every draft chip; a confirmed fact never carries it (D-156). */
  label: string;
  fragment: CompanyImportFragment;
  /** Entries already applied/rejected in an earlier review pass — skipped entirely. */
  resolved?: Record<string, ImportDraftResolution>;
}

/** A draft entry with no counterpart in the current document. */
export type CompanyImportNewEntry =
  | { kind: "intro"; entryKey: string; text: string; sourceId: string; sourceLabel: string }
  | {
      kind: "fact";
      entryKey: string;
      label: string;
      value: string;
      sourceId: string;
      sourceLabel: string;
    }
  | {
      kind: "link";
      entryKey: string;
      label: string;
      url: string;
      sourceId: string;
      sourceLabel: string;
    };

/** A drafted fact whose normalized label matches a current fact with a different value. */
export interface CompanyImportConflict {
  entryKey: string;
  /** Index of the matched fact in the CURRENT `facts` array. */
  index: number;
  /** The CURRENT fact's display label (values are never rewritten by normalization). */
  label: string;
  currentValue: string;
  draftValue: string;
  sourceId: string;
  sourceLabel: string;
}

/** A draft entry fully covered by the current document (or an earlier draft). */
export interface CompanyImportDuplicate {
  entryKey: string;
  sourceId: string;
}

export interface CompanyImportReview {
  news: CompanyImportNewEntry[];
  conflicts: CompanyImportConflict[];
  duplicates: CompanyImportDuplicate[];
  /** The completion banner's numbers: N drafts (news) / M conflicts. */
  summary: { drafts: number; conflicts: number };
}

/**
 * Classify every unresolved draft entry against the current profile.
 * Cross-source dedupe mirrors `computeImportReview`: the first source to
 * claim an entry key wins, later claims collapse into `duplicates` (never
 * shown, never counted).
 */
export function computeCompanyImportReview(
  current: CompanyProfile | null,
  sources: readonly CompanyImportReviewSourceInput[],
): CompanyImportReview {
  const news: CompanyImportNewEntry[] = [];
  const conflicts: CompanyImportConflict[] = [];
  const duplicates: CompanyImportDuplicate[] = [];
  const seenDraftKeys = new Set<string>();

  const currentIntro = current?.intro?.trim() ?? "";
  const currentFacts = current?.facts ?? [];
  const factIndexByLabel = new Map<string, number>();
  for (const [index, fact] of currentFacts.entries()) {
    const key = normalizeForIdentity(fact.label);
    if (!factIndexByLabel.has(key)) factIndexByLabel.set(key, index);
  }
  const knownUrls = new Set((current?.links ?? []).map((link) => link.url));

  for (const source of sources) {
    const { fragment } = source;

    const intro = fragment.intro?.trim() ?? "";
    if (intro !== "") {
      const entryKey = COMPANY_IMPORT_INTRO_KEY;
      if (source.resolved?.[entryKey] === undefined) {
        if (currentIntro !== "") {
          // A confirmed intro means the incoming intro neither stands nor
          // counts, not even as a conflict. Imports never grow an
          // already-confirmed intro.
        } else if (seenDraftKeys.has(entryKey)) {
          duplicates.push({ entryKey, sourceId: source.sourceId });
        } else {
          seenDraftKeys.add(entryKey);
          news.push({
            kind: "intro",
            entryKey,
            text: fragment.intro as string,
            sourceId: source.sourceId,
            sourceLabel: source.label,
          });
        }
      }
    }

    for (const fact of fragment.facts ?? []) {
      const entryKey = companyFactEntryKey(fact.label);
      if (source.resolved?.[entryKey] !== undefined) continue;
      if (seenDraftKeys.has(entryKey)) {
        duplicates.push({ entryKey, sourceId: source.sourceId });
        continue;
      }
      seenDraftKeys.add(entryKey);
      const index = factIndexByLabel.get(normalizeForIdentity(fact.label));
      if (index === undefined) {
        news.push({
          kind: "fact",
          entryKey,
          label: fact.label,
          value: fact.value,
          sourceId: source.sourceId,
          sourceLabel: source.label,
        });
        continue;
      }
      const matched = currentFacts[index] as CompanyFact;
      if (matched.value.trim() === fact.value.trim()) {
        duplicates.push({ entryKey, sourceId: source.sourceId });
        continue;
      }
      conflicts.push({
        entryKey,
        index,
        label: matched.label,
        currentValue: matched.value,
        draftValue: fact.value,
        sourceId: source.sourceId,
        sourceLabel: source.label,
      });
    }

    for (const link of fragment.links ?? []) {
      const entryKey = companyLinkEntryKey(link.url);
      if (source.resolved?.[entryKey] !== undefined) continue;
      if (seenDraftKeys.has(entryKey) || knownUrls.has(link.url)) {
        duplicates.push({ entryKey, sourceId: source.sourceId });
        continue;
      }
      seenDraftKeys.add(entryKey);
      news.push({
        kind: "link",
        entryKey,
        label: link.label,
        url: link.url,
        sourceId: source.sourceId,
        sourceLabel: source.label,
      });
    }
  }

  return {
    news,
    conflicts,
    duplicates,
    summary: { drafts: news.length, conflicts: conflicts.length },
  };
}

/** One review outcome the human chose: an entry to apply, with the conflict side. */
export interface CompanyImportSelection {
  entryKey: string;
  /** Conflicts only: which value stands. Absent/`"current"` = the current value (the default). */
  take?: "current" | "draft";
}

function applyConflictDraft(facts: CompanyFact[], conflict: CompanyImportConflict) {
  const matched = facts[conflict.index];
  if (
    matched !== undefined &&
    normalizeForIdentity(matched.label) === normalizeForIdentity(conflict.label)
  ) {
    facts[conflict.index] = { ...matched, value: conflict.draftValue };
  }
}

/**
 * Fold the human's selections into a canonical profile (pure — the caller saves through `saveCompanyProfile`).
 * Invariant (fast-check pinned): as long as no selection says `take: "draft"`, every current value survives
 * unchanged — news only APPEND (`{ label, value }`; the tray row's label stays on the draft), conflicts resolved to the current value
 * write nothing, and unknown entry keys are ignored. Intro news exist only when the current intro is empty, so
 * an intro apply never overwrites confirmed prose.
 */
export function applyCompanyImportReview(
  current: CompanyProfile | null,
  review: CompanyImportReview,
  selections: readonly CompanyImportSelection[],
): CompanyProfile {
  let intro = current?.intro ?? "";
  const facts: CompanyFact[] = [...(current?.facts ?? [])];
  const links: CompanyLink[] = [...(current?.links ?? [])];

  const newsByKey = new Map(review.news.map((entry) => [entry.entryKey, entry]));
  const conflictsByKey = new Map(review.conflicts.map((entry) => [entry.entryKey, entry]));

  for (const selection of selections) {
    const news = newsByKey.get(selection.entryKey);
    if (news !== undefined) {
      if (news.kind === "intro") {
        intro = news.text;
      } else if (news.kind === "fact") {
        facts.push({ label: news.label, value: news.value });
      } else {
        links.push({ label: news.label, url: news.url });
      }
      continue;
    }
    const conflict = conflictsByKey.get(selection.entryKey);
    if (conflict === undefined || selection.take !== "draft") continue;
    applyConflictDraft(facts, conflict);
  }

  return companyProfileSchema.parse({
    schemaVersion: COMPANY_PROFILE_VERSION,
    ...(intro.trim() === "" ? {} : { intro }),
    ...(facts.length === 0 ? {} : { facts }),
    ...(links.length === 0 ? {} : { links }),
  });
}
