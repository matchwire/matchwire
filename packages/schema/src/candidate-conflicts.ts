import type { CandidateProfile } from "./candidate";
import { normalizeSkillTerm } from "./candidate-facets";
import { type ArrayEntry, duplicateEntryKey } from "./candidate-merge";
import type { ImportDraftResolution, ImportFragment } from "./import-source";
import { normalizeLinkUrl } from "./link-networks";

/**
 * Import-review conflict detection: the pure functions that turn "current document + drafted fragments" into
 * ONE review — new entries, silent duplicates, and per-field conflicts whose default is always the current
 * value.
 *
 * This is deliberately NOT `candidate-merge.ts`'s `DUPLICATE_KEYERS` (exact dedupe of identical claims): this
 * module detects "the SAME real-world entity with a DIFFERENT value" at field granularity. Nothing here
 * mutates: applying a review outcome goes through the entry operations, and unless the reviewer picks a draft
 * value the current document is untouched (the fast-check property in the test file pins that).
 */

/**
 * The exposed (editable) fields per entry section — the entry-form
 * vocabulary, hosted here as the canonical copy so the conflict detector and
 * the web tier share one list. Conflicts are only ever raised on these
 * fields: a non-exposed stored field can't be reviewed, so it is never
 * offered for overwrite (carryover keeps it intact on apply).
 */
export const ENTRY_SECTION_FIELDS = {
  // `current` is exposed so the entry forms OWN it: an edit
  // submission's period value replaces the stored declaration instead of the
  // carry-over silently keeping a stale one. Conflict chips never fire on it
  // (`fieldText` reads strings only — a boolean is not reviewable text).
  work: [
    "name",
    "position",
    "department",
    "startDate",
    "endDate",
    "current",
    "summary",
    "employmentType",
  ],
  education: ["institution", "area", "studyType", "level", "startDate", "endDate", "current"],
  skills: ["name", "proficiency"],
  languages: ["language", "fluency"],
  certificates: ["name", "date", "issuer"],
  awards: ["title", "date", "awarder"],
  publications: ["name", "url"],
  projects: ["name", "url"],
  volunteer: ["organization", "url"],
} as const satisfies Record<string, readonly string[]>;

export type EntrySection = keyof typeof ENTRY_SECTION_FIELDS;

/** The nine reviewable sections, in canonical document order. */
export const ENTRY_SECTIONS_ORDER = [
  "work",
  "education",
  "skills",
  "languages",
  "certificates",
  "awards",
  "publications",
  "projects",
  "volunteer",
] as const satisfies readonly EntrySection[];

/** One entry of one reviewable section (the union the review moves around). */
export type EntrySectionEntry = ArrayEntry<EntrySection>;

/**
 * Identity normalization uses NFKC (full/half width, compatibility forms),
 * trim, case-fold, inner whitespace collapsed. Used ONLY to decide "same
 * entity" — values themselves are never rewritten.
 */
export function normalizeForIdentity(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * The stable key of one DRAFT entry (the `resolved` record's key): section +
 * the identity-normalized exact-match tuple. Keys a draft entry itself, not
 * its match — two different drafts for the same company keep distinct keys.
 */
export function importEntryKey<K extends EntrySection>(section: K, entry: ArrayEntry<K>): string {
  return `${section}:${normalizeForIdentity(duplicateEntryKey(section, entry))}`;
}

/** Month-precision date proximity: equal truncated to YYYY-MM, or one side absent. */
function startDateNear(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return true;
  return a.slice(0, 7) === b.slice(0, 7);
}

export function sameIdentityText(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return normalizeForIdentity(a) === normalizeForIdentity(b);
}

/**
 * Same real-world entity: work history = normalized company + nearby startDate; education = normalized
 * institution + nearby startDate; skills = {@link normalizeSkillTerm} key (THE skill fold — kana⇄kana and
 * whitespace respellings are one skill, so a kana-variant draft classifies as conflict/update instead of a
 * "new" entry whose apply the write contract would reject); certificates = the same
 * {@link normalizeSkillTerm} key over the name alone (the write contract's fold identity, so a
 * kana-variant or date/issuer-differing draft classifies as conflict/update, never as a doomed "new" entry);
 * every other section = its exact-match duplicate key, identity-normalized. ±N-month fuzziness is
 * deliberately absent — a wrong merge costs more than a duplicate row the reviewer can dismiss.
 */
export function isSameEntity<K extends EntrySection>(
  section: K,
  current: ArrayEntry<K>,
  draft: ArrayEntry<K>,
): boolean {
  if (section === "work") {
    const a = current as ArrayEntry<"work">;
    const b = draft as ArrayEntry<"work">;
    return sameIdentityText(a.name, b.name) && startDateNear(a.startDate, b.startDate);
  }
  if (section === "education") {
    const a = current as ArrayEntry<"education">;
    const b = draft as ArrayEntry<"education">;
    return (
      sameIdentityText(a.institution, b.institution) && startDateNear(a.startDate, b.startDate)
    );
  }
  if (section === "skills") {
    const a = current as ArrayEntry<"skills">;
    const b = draft as ArrayEntry<"skills">;
    return normalizeSkillTerm(a.name) === normalizeSkillTerm(b.name);
  }
  if (section === "certificates") {
    const a = current as ArrayEntry<"certificates">;
    const b = draft as ArrayEntry<"certificates">;
    return normalizeSkillTerm(a.name) === normalizeSkillTerm(b.name);
  }
  return (
    normalizeForIdentity(duplicateEntryKey(section, current)) ===
    normalizeForIdentity(duplicateEntryKey(section, draft))
  );
}

/** One drafted fragment entering the review, with its consumption record. */
export interface ImportReviewSourceInput {
  sourceId: string;
  /** Display attribution (file name / URL / LAPRAS) — rides into every chip. */
  label: string;
  fragment: ImportFragment;
  /** Entries already applied or dismissed in an earlier review pass — skipped entirely. */
  resolved?: Record<string, ImportDraftResolution>;
}

/**
 * One source's draft folded into a review card. A conflict card can fold
 * SEVERAL draft keys onto one current entry, so each holder carries its own
 * `entryKey` — the pair (`sourceId`, `entryKey`) is what apply/dismiss
 * consumes, for every holder at once.
 */
export interface ImportReviewHolder {
  sourceId: string;
  sourceLabel: string;
  entryKey: string;
}

/**
 * One distinct drafted value for one exposed field, with the holders that
 * drafted it. Values dedupe by trimmed EXACT match only — identity
 * normalization here would silently swallow the very respelling variants the
 * review exists to surface. The head `sourceId`/`entryKey` name the
 * canonical-first holder: an apply references the option by that pair, never
 * by echoing the value.
 */
export interface ImportReviewValueOption {
  value: string;
  sourceId: string;
  sourceLabel: string;
  entryKey: string;
  /** Every holder drafting this exact value (canonical order). */
  holders: ImportReviewHolder[];
}

/**
 * An exposed field where the card's holders draft ≥2 DISTINCT values — the
 * card's entry carries `options[0]` (the canonical default), and the reviewer
 * may pick any other holder's value instead.
 */
export interface ImportReviewVariantField {
  field: string;
  options: ImportReviewValueOption[];
}

/**
 * A draft entry with no same-entity match in the current document. Same-key
 * drafts from N sources fold into ONE card: `entry` is the canonical-first
 * holder's entry with absent exposed fields filled from sibling holders (a
 * value only one source drafted is complementary, not conflicting), and
 * `variantFields` lists the fields where holders disagree.
 */
export interface ImportReviewNewEntry {
  section: EntrySection;
  entry: EntrySectionEntry;
  entryKey: string;
  /** Canonical-first holder — the card's representative attribution. */
  sourceId: string;
  sourceLabel: string;
  /** Every source holding this draft key, canonical order. */
  holders: ImportReviewHolder[];
  /** Exposed fields whose holders drafted ≥2 distinct values. */
  variantFields: ImportReviewVariantField[];
}

/**
 * One conflicting exposed field. `currentValue`/`draftValue` keep the
 * two-value chip contract (`draftValue` is always `options[0].value`);
 * `options` lists EVERY distinct drafted value differing from the current
 * one, each with its holders' attribution.
 */
export interface ImportReviewConflictField {
  field: string;
  currentValue: string | undefined;
  draftValue: string;
  options: ImportReviewValueOption[];
}

/**
 * ONE card per conflicting CURRENT entry: every unresolved draft matching the
 * same (section, index) folds into it — same-key siblings and different-key
 * same-entity drafts alike — so competing sources never race each other
 * card-by-card. The default of every field stays the current value.
 */
export interface ImportReviewConflict {
  section: EntrySection;
  /** Index of the matched entry in the CURRENT document's section array. */
  index: number;
  entry: EntrySectionEntry;
  entryKey: string;
  /** Canonical-first holder — the card's representative attribution. */
  sourceId: string;
  sourceLabel: string;
  /** Every folded draft (source × entryKey), canonical order. */
  holders: ImportReviewHolder[];
  fields: ImportReviewConflictField[];
}

/** A draft entry fully covered by an existing entry (or an earlier draft). */
export interface ImportReviewDuplicate {
  section: EntrySection;
  entryKey: string;
  sourceId: string;
}

/**
 * The sentinel `resolved` key of the basics-summary draft. basics is not an
 * entry section, so the identity part of the `section:identity` grammar is a
 * fixed token — one summary slot per source, whatever the draft text says.
 */
export const IMPORT_SUMMARY_ENTRY_KEY = "basics:summary";

/**
 * One distinct drafted value of a basics card, with its holders — the basics
 * mirror of {@link ImportReviewValueOption} (basics drafts share one sentinel
 * key, so attribution needs no per-holder entryKey). The card's `draftValue`
 * is always `values[0].value`; an apply may pick another value by naming any
 * of its holding sources.
 */
export interface ImportReviewBasicsValue {
  value: string;
  /** Canonical-first holder of this exact value. */
  sourceId: string;
  sourceLabel: string;
  /** Every source drafting this exact value, canonical order. */
  sourceIds: string[];
}

/**
 * The ONE self-introduction draft card: offered only while the
 * current summary is blank, and grouped across sources like duplicate entries
 * — the first unresolved holder supplies the text and attribution, and
 * `sourceIds` lists every holder so apply/dismiss consumes them all at once
 * (a per-source resolution would resurface the card from the next source).
 */
export interface ImportReviewSummaryDraft {
  entryKey: typeof IMPORT_SUMMARY_ENTRY_KEY;
  draftValue: string;
  /** Representative (first unresolved) source — the card's attribution. */
  sourceId: string;
  sourceLabel: string;
  /** Every source holding an unresolved summary draft, representative included. */
  sourceIds: string[];
  /** Every DISTINCT drafted value, attribution attached; `values[0].value === draftValue`. */
  values: ImportReviewBasicsValue[];
}

/**
 * The sentinel `resolved` key of the basics-label (headline) draft — the
 * same fixed-token grammar as {@link IMPORT_SUMMARY_ENTRY_KEY}.
 */
export const IMPORT_LABEL_ENTRY_KEY = "basics:label";

/**
 * The sentinel `resolved` key of the basics-name draft — the same
 * fixed-token grammar as {@link IMPORT_SUMMARY_ENTRY_KEY}.
 */
export const IMPORT_NAME_ENTRY_KEY = "basics:name";

/**
 * The ONE name draft card, symmetric with the summary card: offered
 * only while the current name is blank — the name is identity, so a filled
 * value never gets an overwrite proposal (unlike the headline) — and grouped
 * across sources so one apply/dismiss consumes every holder at once.
 */
export interface ImportReviewNameDraft {
  entryKey: typeof IMPORT_NAME_ENTRY_KEY;
  draftValue: string;
  /** Representative (first unresolved) source — the card's attribution. */
  sourceId: string;
  sourceLabel: string;
  /** Every source holding an unresolved name draft, representative included. */
  sourceIds: string[];
  /** Every DISTINCT drafted value, attribution attached; `values[0].value === draftValue`. */
  values: ImportReviewBasicsValue[];
}

/**
 * The sentinel `resolved` key of the basics-url (link) draft — the same
 * fixed-token grammar as {@link IMPORT_SUMMARY_ENTRY_KEY}.
 */
export const IMPORT_URL_ENTRY_KEY = "basics:url";

/**
 * The ONE link draft card, symmetric with the summary card: offered
 * only while the current `basics.url` is blank — the links section stays the
 * sole URL editing surface, so a filled value never gets an overwrite
 * proposal — and never for a URL the candidate already keeps in
 * `basics.profiles` (same normalization as the links section's dedupe).
 * Grouped across sources so one apply/dismiss consumes every holder at once.
 */
export interface ImportReviewUrlDraft {
  entryKey: typeof IMPORT_URL_ENTRY_KEY;
  draftValue: string;
  /** Representative (first non-duplicate) source — the card's attribution. */
  sourceId: string;
  sourceLabel: string;
  /** Every source holding an unresolved url draft, representative included. */
  sourceIds: string[];
  /** Every DISTINCT proposable (non-kept) value, attribution attached; `values[0].value === draftValue`. */
  values: ImportReviewBasicsValue[];
}

/**
 * Classification of every `basics` fragment field into the review surface
 * that presents it: `name`/`label`/`summary` stay basics cards, `url` and
 * `profiles` belong to the links section, and `location` has no
 * deterministic write path in the review, so it surfaces as an explicit
 * unclassified card (dismiss only — never silently dropped, never written).
 * Exhaustive over the basics schema by construction: a new basics field
 * fails the `satisfies` until it is classified here, so no field can fall
 * into a surface silently (the test file pins the key set against the
 * schema at runtime too).
 */
export const IMPORT_BASICS_FIELD_CLASSIFICATION = {
  name: "basics",
  label: "basics",
  summary: "basics",
  url: "links",
  profiles: "links",
  location: "unclassified",
} as const satisfies Record<keyof CandidateProfile["basics"], "basics" | "links" | "unclassified">;

/** The basics fields the review can only present as explicit unclassified cards. */
export const UNCLASSIFIED_BASICS_FIELDS = Object.entries(IMPORT_BASICS_FIELD_CLASSIFICATION)
  .filter(([, surface]) => surface === "unclassified")
  .map(([field]) => field as keyof CandidateProfile["basics"]);

/**
 * The sentinel `resolved` key prefix of one `basics.profiles` link draft.
 * The identity part of the `section:identity` grammar is the NORMALIZED
 * url, so the key is deterministic and order-independent: however many
 * sources (or raw respellings folding to one canonical URL) draft the same
 * link, they share one key and one card.
 */
export const IMPORT_PROFILE_LINK_KEY_PREFIX = "basics:profiles:";

/** The stable key of one drafted `basics.profiles` link. */
export function importLinkEntryKey(url: string): string {
  return `${IMPORT_PROFILE_LINK_KEY_PREFIX}${normalizeLinkUrl(url.trim())}`;
}

/**
 * One drafted external-profile link: a `basics.profiles` row some
 * source drafted whose normalized URL the candidate does not already keep
 * (`basics.url` + `basics.profiles`, the links section's own dedupe).
 * Same-URL drafts from N sources fold into ONE card keyed by
 * {@link importLinkEntryKey}; one apply/dismiss consumes every holder at
 * once (the basics cards' group-resolution contract).
 */
export interface ImportReviewLinkDraft {
  entryKey: string;
  /** The canonical (normalized) URL — what the card shows and an apply appends. */
  draftValue: string;
  /** Canonical-first holder — the card's representative attribution. */
  sourceId: string;
  sourceLabel: string;
  /** Every source holding this link unresolved, canonical order (each holder's entryKey is the card's own). */
  holders: ImportReviewHolder[];
}

/**
 * One drafted basics field the review cannot deterministically write: classified `unclassified` in
 * {@link IMPORT_BASICS_FIELD_CLASSIFICATION}. The card is explicit — the
 * value is shown and counted, never silently dropped — and dismiss-only,
 * because no apply target exists. One card per field, holders folded.
 */
export interface ImportReviewUnclassifiedDraft {
  entryKey: string;
  /** The basics field name (today only `location`). */
  field: string;
  /** Every DISTINCT drafted value as compact display text, canonical order. */
  values: string[];
  /** Canonical-first holder — the card's representative attribution. */
  sourceId: string;
  sourceLabel: string;
  /** Every source holding this field unresolved, canonical order (each holder's entryKey is the card's own). */
  holders: ImportReviewHolder[];
}

/**
 * The ONE headline draft card, symmetric with the summary card:
 * grouped across sources, and apply/dismiss consumes every holder at once.
 * Unlike the summary it is offered whenever the drafted headline DIFFERS
 * from the current one — a headline is a one-line value the candidate can
 * compare at a glance, so the card may propose a replacement.
 */
export interface ImportReviewLabelDraft {
  entryKey: typeof IMPORT_LABEL_ENTRY_KEY;
  draftValue: string;
  /** Representative (first differing) source — the card's attribution. */
  sourceId: string;
  sourceLabel: string;
  /** Every source holding an unresolved label draft, representative included. */
  sourceIds: string[];
  /** Every DISTINCT drafted value differing from the current headline; `values[0].value === draftValue`. */
  values: ImportReviewBasicsValue[];
  /**
   * True when the card proposes REPLACING a non-blank current headline
   * (rather than filling an empty one) — derived from the same inputs as
   * the card itself, so bulk surfaces can exclude replacement proposals
   * without re-comparing values on their own.
   */
  overwrite: boolean;
}

export interface ImportReview {
  news: ImportReviewNewEntry[];
  conflicts: ImportReviewConflict[];
  duplicates: ImportReviewDuplicate[];
  /** Null when the current summary is non-empty or no unresolved draft exists. */
  summary: ImportReviewSummaryDraft | null;
  /** Null when no unresolved label draft differs from the current headline. */
  label: ImportReviewLabelDraft | null;
  /** Null when the current name is non-empty or no unresolved draft exists. */
  name: ImportReviewNameDraft | null;
  /** Null when the current url is set, every draft duplicates an existing link, or no unresolved draft exists. */
  url: ImportReviewUrlDraft | null;
  /** Drafted `basics.profiles` links not already kept, one card per normalized URL. */
  links: ImportReviewLinkDraft[];
  /** Drafted basics fields with no deterministic write path, one explicit card per field. */
  unclassified: ImportReviewUnclassifiedDraft[];
}

/**
 * The reviewable text of one exposed field. Strings only — a boolean like
 * `work.current` is not reviewable text — with ONE structured
 * exception: `skills.proficiency` renders as its ordinal level ("3"), because
 * leaving it unreadable made every proficiency difference an invisible
 * duplicate — the apply path composes the raw structured value, so
 * the string here is presentation and choice identity, never what is written.
 */
export function reviewFieldText(entry: EntrySectionEntry, field: string): string | undefined {
  const value = (entry as Record<string, unknown>)[field];
  if (field === "proficiency" && typeof value === "object" && value !== null) {
    const level = (value as { level?: unknown }).level;
    return typeof level === "number" ? String(level) : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

const fieldText = reviewFieldText;

/**
 * The canonical-first entry with each exposed field it left blank filled from
 * the first sibling drafting one — a value only one holder carries is
 * complementary detail, never a conflict. Shared with the web tier's apply
 * path so the entry a news card SHOWS and the entry an apply WRITES are one
 * computation.
 */
export function mergeComplementaryEntry<K extends EntrySection>(
  section: K,
  entries: readonly ArrayEntry<K>[],
): ArrayEntry<K> {
  const rep = entries[0] as ArrayEntry<K>;
  const merged = { ...(rep as Record<string, unknown>) };
  for (const field of ENTRY_SECTION_FIELDS[section]) {
    if (fieldText(merged as EntrySectionEntry, field) !== undefined) continue;
    const donor = entries.find((entry) => fieldText(entry, field) !== undefined);
    if (donor !== undefined) merged[field] = (donor as Record<string, unknown>)[field];
  }
  return merged as ArrayEntry<K>;
}

/**
 * Sources in canonical order (sourceId ascending): the review is computed
 * over content, never over registration or extraction-completion order, so
 * the same source set yields a deep-equal review under any input permutation.
 */
function canonicalSources(sources: readonly ImportReviewSourceInput[]): ImportReviewSourceInput[] {
  return [...sources].sort((a, b) =>
    a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0,
  );
}

/** Distinct drafted values (exact trimmed match) over basics holders, canonical order. */
function basicsValuesOf(
  holders: ReadonlyArray<{ source: ImportReviewSourceInput; draftValue: string }>,
): ImportReviewBasicsValue[] {
  const byValue = new Map<string, ImportReviewBasicsValue>();
  for (const holder of holders) {
    const existing = byValue.get(holder.draftValue);
    if (existing === undefined) {
      byValue.set(holder.draftValue, {
        value: holder.draftValue,
        sourceId: holder.source.sourceId,
        sourceLabel: holder.source.label,
        sourceIds: [holder.source.sourceId],
      });
    } else {
      existing.sourceIds.push(holder.source.sourceId);
    }
  }
  return [...byValue.values()];
}

/** One source's unresolved draft entry inside the entry-section walk. */
interface DraftHolder {
  source: ImportReviewSourceInput;
  entryKey: string;
  entry: EntrySectionEntry;
}

function holderView(holder: Pick<DraftHolder, "source" | "entryKey">): ImportReviewHolder {
  return {
    sourceId: holder.source.sourceId,
    sourceLabel: holder.source.label,
    entryKey: holder.entryKey,
  };
}

/**
 * Distinct drafted values of one exposed field over a card's holders — exact
 * trimmed match (see {@link ImportReviewValueOption}), excluding the current
 * value (a draft agreeing with the document proposes nothing).
 */
function fieldOptionsOf(
  holders: readonly DraftHolder[],
  field: string,
  exclude: string | undefined,
): ImportReviewValueOption[] {
  const byValue = new Map<string, ImportReviewValueOption>();
  for (const holder of holders) {
    const value = fieldText(holder.entry, field);
    if (value === undefined || value === exclude) continue;
    const existing = byValue.get(value);
    if (existing === undefined) {
      byValue.set(value, {
        value,
        sourceId: holder.source.sourceId,
        sourceLabel: holder.source.label,
        entryKey: holder.entryKey,
        holders: [holderView(holder)],
      });
    } else {
      existing.holders.push(holderView(holder));
    }
  }
  return [...byValue.values()];
}

/**
 * ONE news card for every source holding the same draft key. The entry is the
 * canonical-first holder's, with an exposed field the representative left
 * blank filled from the first sibling drafting one (a value only one side
 * holds is complementary detail, not a conflict); fields where holders draft
 * ≥2 distinct values become `variantFields`, the entry carrying `options[0]`.
 */
function buildNewsCard(
  section: EntrySection,
  entryKey: string,
  holders: readonly DraftHolder[],
): ImportReviewNewEntry {
  const rep = holders[0] as DraftHolder;
  const merged = mergeComplementaryEntry(
    section,
    holders.map((holder) => holder.entry as never),
  );
  const variantFields: ImportReviewVariantField[] = [];
  for (const field of ENTRY_SECTION_FIELDS[section]) {
    const options = fieldOptionsOf(holders, field, undefined);
    if (options.length >= 2) variantFields.push({ field, options });
  }
  return {
    section,
    entry: merged as EntrySectionEntry,
    entryKey,
    sourceId: rep.source.sourceId,
    sourceLabel: rep.source.label,
    holders: holders.map(holderView),
    variantFields,
  };
}

/**
 * ONE conflict card for every draft matching the same current entry, or null
 * when no holder differs from it on any exposed field (all duplicates).
 */
function buildConflictCard(
  section: EntrySection,
  index: number,
  matched: EntrySectionEntry,
  holders: readonly DraftHolder[],
): ImportReviewConflict | null {
  const fields: ImportReviewConflictField[] = [];
  for (const field of ENTRY_SECTION_FIELDS[section]) {
    const currentValue = fieldText(matched, field);
    const options = fieldOptionsOf(holders, field, currentValue);
    const first = options[0];
    if (first === undefined) continue;
    fields.push({ field, currentValue, draftValue: first.value, options });
  }
  if (fields.length === 0) return null;
  const rep = holders[0] as DraftHolder;
  return {
    section,
    index,
    entry: rep.entry,
    entryKey: rep.entryKey,
    sourceId: rep.source.sourceId,
    sourceLabel: rep.source.label,
    holders: holders.map(holderView),
    fields,
  };
}

/**
 * One source's unresolved summary draft text (trimmed — the card shows and an apply writes exactly this,
 * so a raw-fallback draft never carries padding whitespace into the document), or null (absent, blank, or
 * already resolved).
 */
function unresolvedSummaryDraft(source: ImportReviewSourceInput): string | null {
  const value = source.fragment.basics?.summary?.trim();
  if (
    value === undefined ||
    value === "" ||
    source.resolved?.[IMPORT_SUMMARY_ENTRY_KEY] !== undefined
  )
    return null;
  return value;
}

/**
 * The basics-summary card: only while the CURRENT summary is blank (this review fills an empty slot — it
 * never offers to overwrite; see the spec's Non-goals), and at most one card however many sources drafted
 * one. Resolving never happens here — the pure function reports every holding source for the caller.
 */
function computeSummaryDraft(
  current: CandidateProfile,
  sources: readonly ImportReviewSourceInput[],
): ImportReviewSummaryDraft | null {
  if ((current.basics.summary ?? "").trim() !== "") return null;
  const holders = sources.flatMap((source) => {
    const draftValue = unresolvedSummaryDraft(source);
    return draftValue === null ? [] : [{ source, draftValue }];
  });
  const first = holders[0];
  if (first === undefined) return null;
  return {
    entryKey: IMPORT_SUMMARY_ENTRY_KEY,
    draftValue: first.draftValue,
    sourceId: first.source.sourceId,
    sourceLabel: first.source.label,
    sourceIds: holders.map((holder) => holder.source.sourceId),
    values: basicsValuesOf(holders),
  };
}

/**
 * One source's unresolved label draft text (trimmed), or null (absent, blank, or already resolved) —
 * the label mirror of {@link unresolvedSummaryDraft}.
 */
function unresolvedLabelDraft(source: ImportReviewSourceInput): string | null {
  const value = source.fragment.basics?.label?.trim();
  if (
    value === undefined ||
    value === "" ||
    source.resolved?.[IMPORT_LABEL_ENTRY_KEY] !== undefined
  )
    return null;
  return value;
}

/**
 * The headline card: shown only while some unresolved draft DIFFERS from the current
 * headline — a draft equal to the current value has nothing to offer. `sourceIds` still lists EVERY
 * unresolved holder (differing or not) so one apply/dismiss consumes them all and no sibling source
 * resurfaces the card with yesterday's value.
 */
function computeLabelDraft(
  current: CandidateProfile,
  sources: readonly ImportReviewSourceInput[],
): ImportReviewLabelDraft | null {
  const currentLabel = (current.basics.label ?? "").trim();
  const holders = sources.flatMap((source) => {
    const draftValue = unresolvedLabelDraft(source);
    return draftValue === null ? [] : [{ source, draftValue }];
  });
  const differing = holders.filter((holder) => holder.draftValue !== currentLabel);
  const first = differing[0];
  if (first === undefined) return null;
  return {
    entryKey: IMPORT_LABEL_ENTRY_KEY,
    draftValue: first.draftValue,
    sourceId: first.source.sourceId,
    sourceLabel: first.source.label,
    sourceIds: holders.map((holder) => holder.source.sourceId),
    values: basicsValuesOf(differing),
    overwrite: currentLabel !== "",
  };
}

/**
 * One source's unresolved name draft text (trimmed), or null (absent, blank, or already resolved) —
 * the name mirror of {@link unresolvedSummaryDraft}.
 */
function unresolvedNameDraft(source: ImportReviewSourceInput): string | null {
  const value = source.fragment.basics?.name?.trim();
  if (value === undefined || value === "" || source.resolved?.[IMPORT_NAME_ENTRY_KEY] !== undefined)
    return null;
  return value;
}

/**
 * The basics-name card: only while the CURRENT name is blank — the summary's fill-the-blank
 * posture, never the label's replacement offer, because a wrong name propagates into `persons.name`, the
 * auth bookkeeping, and every employer-side projection. At most one card however many sources drafted one.
 */
function computeNameDraft(
  current: CandidateProfile,
  sources: readonly ImportReviewSourceInput[],
): ImportReviewNameDraft | null {
  if ((current.basics.name ?? "").trim() !== "") return null;
  const holders = sources.flatMap((source) => {
    const draftValue = unresolvedNameDraft(source);
    return draftValue === null ? [] : [{ source, draftValue }];
  });
  const first = holders[0];
  if (first === undefined) return null;
  return {
    entryKey: IMPORT_NAME_ENTRY_KEY,
    draftValue: first.draftValue,
    sourceId: first.source.sourceId,
    sourceLabel: first.source.label,
    sourceIds: holders.map((holder) => holder.source.sourceId),
    values: basicsValuesOf(holders),
  };
}

/**
 * One source's unresolved url draft text (trimmed), or null (absent, blank, or already resolved) —
 * the url mirror of {@link unresolvedSummaryDraft}.
 */
function unresolvedUrlDraft(source: ImportReviewSourceInput): string | null {
  const value = source.fragment.basics?.url?.trim();
  if (value === undefined || value === "" || source.resolved?.[IMPORT_URL_ENTRY_KEY] !== undefined)
    return null;
  return value;
}

/**
 * The basics-url card: only while the CURRENT url is blank — the summary's fill-the-blank
 * posture, because the links section is the sole URL editing surface and a set homepage never gets an
 * overwrite proposal. A draft that normalize-matches a link already kept in `basics.profiles` (the links
 * section's own dedupe: `parseLinkUrl(url)?.url ?? url`) is never re-proposed; `sourceIds` still lists
 * EVERY unresolved holder so one apply/dismiss consumes them all and no sibling resurfaces the card.
 */
function computeUrlDraft(
  current: CandidateProfile,
  sources: readonly ImportReviewSourceInput[],
): ImportReviewUrlDraft | null {
  if ((current.basics.url ?? "").trim() !== "") return null;
  const holders = sources.flatMap((source) => {
    const draftValue = unresolvedUrlDraft(source);
    return draftValue === null ? [] : [{ source, draftValue }];
  });
  const kept = new Set(
    (current.basics.profiles ?? []).flatMap((profile) =>
      profile.url === undefined ? [] : [normalizeLinkUrl(profile.url)],
    ),
  );
  const proposable = holders.filter((holder) => !kept.has(normalizeLinkUrl(holder.draftValue)));
  const first = proposable[0];
  if (first === undefined) return null;
  return {
    entryKey: IMPORT_URL_ENTRY_KEY,
    draftValue: first.draftValue,
    sourceId: first.source.sourceId,
    sourceLabel: first.source.label,
    sourceIds: holders.map((holder) => holder.source.sourceId),
    values: basicsValuesOf(proposable),
  };
}

function nonBlankNormalizedUrls(url: string | undefined) {
  return url === undefined || url.trim() === "" ? [] : [normalizeLinkUrl(url)];
}

function foldLinkHolder(
  source: ImportReviewSourceInput,
  entryKey: string,
  cards: Map<string, ImportReviewLinkDraft>,
  normalized: string,
) {
  const holder = holderView({ source, entryKey });
  const existing = cards.get(entryKey);
  if (existing === undefined) {
    cards.set(entryKey, {
      entryKey,
      draftValue: normalized,
      sourceId: source.sourceId,
      sourceLabel: source.label,
      holders: [holder],
    });
  } else {
    existing.holders.push(holder);
  }
}

/**
 * The link cards: every drafted `basics.profiles` row with a
 * non-blank URL, folded across sources by normalized URL. A URL the
 * candidate already keeps (`basics.url` + `basics.profiles`, the links
 * section's own dedupe) is never proposed; a within-source repeat of the
 * same normalized URL adds nothing. Sources arrive canonical, so card order
 * is first appearance over (sourceId asc, fragment position asc) — a
 * permutation of the same source set yields the same array.
 */
function computeLinkDrafts(
  current: CandidateProfile,
  sources: readonly ImportReviewSourceInput[],
): ImportReviewLinkDraft[] {
  const kept = new Set(
    [current.basics.url, ...(current.basics.profiles ?? []).map((profile) => profile.url)].flatMap(
      (url) => nonBlankNormalizedUrls(url),
    ),
  );
  const cards = new Map<string, ImportReviewLinkDraft>();
  for (const source of sources) {
    const seenInSource = new Set<string>();
    for (const profile of source.fragment.basics?.profiles ?? []) {
      const url = (profile.url ?? "").trim();
      if (url === "") continue;
      const normalized = normalizeLinkUrl(url);
      if (kept.has(normalized)) continue;
      const entryKey = `${IMPORT_PROFILE_LINK_KEY_PREFIX}${normalized}`;
      if (source.resolved?.[entryKey] !== undefined) continue;
      if (seenInSource.has(entryKey)) continue;
      seenInSource.add(entryKey);
      foldLinkHolder(source, entryKey, cards, normalized);
    }
  }
  return [...cards.values()];
}

/**
 * Compact reviewable text of one unclassified basics value: strings trim,
 * structured values join their non-blank string members — enough for a
 * dismiss-only card to show WHAT would be lost, without pretending to a
 * write shape the review does not have.
 */
function unclassifiedValueText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "object" && value !== null) {
    return Object.values(value)
      .filter((member): member is string => typeof member === "string" && member.trim() !== "")
      .map((member) => member.trim())
      .join(" / ");
  }
  return String(value);
}

/**
 * The unclassified cards: one per {@link UNCLASSIFIED_BASICS_FIELDS}
 * member some source drafted, holders folded under the fixed sentinel key
 * `basics:<field>` so one dismiss consumes every holder at once.
 */
function computeUnclassifiedDrafts(
  sources: readonly ImportReviewSourceInput[],
): ImportReviewUnclassifiedDraft[] {
  const cards: ImportReviewUnclassifiedDraft[] = [];
  for (const field of UNCLASSIFIED_BASICS_FIELDS) {
    const entryKey = `basics:${field}`;
    const holders = sources.flatMap((source) => {
      const value = source.fragment.basics?.[field];
      if (value === undefined || source.resolved?.[entryKey] !== undefined) return [];
      const text = unclassifiedValueText(value);
      return text === "" ? [] : [{ source, text }];
    });
    const first = holders[0];
    if (first === undefined) continue;
    const values: string[] = [];
    for (const holder of holders) {
      if (!values.includes(holder.text)) values.push(holder.text);
    }
    cards.push({
      entryKey,
      field,
      values,
      sourceId: first.source.sourceId,
      sourceLabel: first.source.label,
      holders: holders.map(({ source }) => holderView({ source, entryKey })),
    });
  }
  return cards;
}

function canonicalHolderOrder(a: DraftHolder, b: DraftHolder) {
  return a.source.sourceId < b.source.sourceId
    ? -1
    : a.source.sourceId > b.source.sourceId
      ? 1
      : a.entryKey < b.entryKey
        ? -1
        : a.entryKey > b.entryKey
          ? 1
          : 0;
}

/**
 * Classify every unresolved draft entry against the current document: no same-entity match → `news`; match with
 * every exposed draft field equal or absent (across every holder) → `duplicates` (never shown); match with ≥1
 * differing exposed field → `conflicts`, ONE card per matched current entry, each chip defaulting to the current
 * value with every distinct drafted value as an attributed option. Same-key drafts from N sources fold into one
 * card as holders — never silently dropped — and only a repeated key WITHIN one source stays a plain duplicate
 * (one source stating one claim twice adds nothing; the apply lookup reads its first occurrence). The walk runs
 * over {@link canonicalSources}, so the same source set yields a deep-equal review under any input order.
 * Alongside the entry sections, at most one basics-summary card rides in `summary`, at most one
 * headline card in `label`, at most one name card in `name`, and at most one link card
 * in `url`. Drafted `basics.profiles` links ride in `links` (one card per normalized URL) and
 * drafted basics fields with no write path ride in `unclassified` — every basics field lands in
 * exactly one of these surfaces per {@link IMPORT_BASICS_FIELD_CLASSIFICATION}.
 */
export function computeImportReview(
  current: CandidateProfile,
  sources: readonly ImportReviewSourceInput[],
): ImportReview {
  const sorted = canonicalSources(sources);
  const news: ImportReviewNewEntry[] = [];
  const conflicts: ImportReviewConflict[] = [];
  const duplicates: ImportReviewDuplicate[] = [];

  for (const section of ENTRY_SECTIONS_ORDER) {
    const currentEntries: readonly EntrySectionEntry[] = current[section] ?? [];

    // Key-groups in canonical order: first appearance over (sourceId asc,
    // fragment position asc) — for a single source this is fragment order.
    const groups = new Map<string, DraftHolder[]>();
    for (const source of sorted) {
      const draftEntries = source.fragment[section];
      if (draftEntries === undefined) continue;
      const seenInSource = new Set<string>();
      for (const entry of draftEntries) {
        const entryKey = importEntryKey(section, entry);
        if (source.resolved?.[entryKey] !== undefined) continue;
        if (seenInSource.has(entryKey)) {
          duplicates.push({ section, entryKey, sourceId: source.sourceId });
          continue;
        }
        seenInSource.add(entryKey);
        const holder: DraftHolder = { source, entryKey, entry };
        const group = groups.get(entryKey);
        if (group === undefined) groups.set(entryKey, [holder]);
        else group.push(holder);
      }
    }

    // Same-key holders share the key tuple, so the entity match is one
    // verdict per group; drafts matching the same CURRENT entry fold further
    // into one card per (section, index).
    const byIndex = new Map<number, DraftHolder[]>();
    for (const group of groups.values()) {
      const rep = group[0] as DraftHolder;
      const index = currentEntries.findIndex((candidate) =>
        isSameEntity(section, candidate, rep.entry),
      );
      if (index === -1) {
        news.push(buildNewsCard(section, rep.entryKey, group));
        continue;
      }
      const folded = byIndex.get(index);
      if (folded === undefined) byIndex.set(index, [...group]);
      else folded.push(...group);
    }

    for (const index of [...byIndex.keys()].sort((a, b) => a - b)) {
      const holders = (byIndex.get(index) as DraftHolder[]).sort((a, b) =>
        canonicalHolderOrder(a, b),
      );
      const matched = currentEntries[index] as EntrySectionEntry;
      const card = buildConflictCard(section, index, matched, holders);
      if (card === null) {
        for (const holder of holders) {
          duplicates.push({ section, entryKey: holder.entryKey, sourceId: holder.source.sourceId });
        }
        continue;
      }
      conflicts.push(card);
    }
  }

  return {
    news,
    conflicts,
    duplicates,
    summary: computeSummaryDraft(current, sorted),
    label: computeLabelDraft(current, sorted),
    name: computeNameDraft(current, sorted),
    url: computeUrlDraft(current, sorted),
    links: computeLinkDrafts(current, sorted),
    unclassified: computeUnclassifiedDrafts(sorted),
  };
}
