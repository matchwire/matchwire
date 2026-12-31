import {
  type CandidateProfile,
  type CandidateProfileSections,
  ENTRY_SECTION_FIELDS,
  normalizeSkillTerm,
} from "@matchwire/schema";
import { deepEqualJson } from "./lib/deep-equal-json";
import { loadProfile, saveProfileSections } from "./profile.server";

/**
 * Entry-unit save intents for /profile. Intent construction
 * (upsert/delete/carry-over/dedupe) stays a
 * pure function over the document the caller read; the WRITE sends the one
 * touched section through `saveProfileSections` (→ the ONE
 * `saveCandidateProfileSections` choke), whose in-transaction
 * version re-check + re-parse is THE gate. On a version conflict the change
 * is re-applied to the latest document exactly once; a second conflict
 * surfaces as 409 so the client keeps the typed form values.
 *
 * An edit that carries what its form opened on — the basics as they were, or
 * the entry as it was — is not re-applied blindly: it is resolved
 * against the document read under the lock, writing only what the form
 * changed onto the entry it opened, and refused when that same field or entry
 * was changed elsewhere in the meantime.
 *
 * A writer whose change is only right for the document it lands on — the
 * import tray's apply — does not build it from its own read: it hands
 * {@link applyEntryChangeToLatest} a function, and the choke calls that with
 * the document it holds under the person's row lock.
 */

/**
 * Per section: the fields the entry FORM exposes. Everything else on a
 * stored entry (`team`/`workplaceType`/`highlights`/`provenance`/…) is
 * carried over server-side on edit — an exposed key ABSENT from the
 * submitted entry was cleared by the user; a non-exposed key always
 * survives from the stored entry.
 */
const ENTRY_SECTIONS = ENTRY_SECTION_FIELDS;

export type EntrySectionName = keyof typeof ENTRY_SECTIONS;

export function isEntrySection(value: string): value is EntrySectionName {
  return Object.hasOwn(ENTRY_SECTIONS, value);
}

export type EntryChange =
  | {
      kind: "upsert";
      section: EntrySectionName;
      index: number;
      entry: Record<string, unknown>;
      /** Insert at `index` instead of replacing or appending, preserving undo position. */
      insert: boolean;
      /**
       * The entry as the editing form opened it — the value address
       * of an edit, as `snapshot` is a delete's: the edit lands on the entry
       * deep-equal to it in the latest document (`index` only picks among
       * duplicates), and is refused when none is left because it was changed
       * or removed elsewhere. Absent, `index` alone addresses the entry.
       */
      snapshot?: Record<string, unknown>;
    }
  | {
      kind: "delete";
      section: EntrySectionName;
      index: number;
      /**
       * The entry the client displayed — the value address of the delete.
       * Deep equality both selects the target and prevents deleting a changed entry.
       */
      snapshot: Record<string, unknown>;
    }
  | {
      // The current annual salary is written only by save-conditions in /conditions.
      kind: "basics";
      basics: Record<string, unknown>;
      /**
       * The basics as the form opened them. Present, only the fields
       * the form changed are written onto the latest basics, and a field that
       * was also changed elsewhere, to something else, refuses the save.
       * Absent, the submitted basics replace the stored ones.
       */
      base?: Record<string, unknown>;
    }
  | {
      /**
       * Bulk skill registration separated by Japanese commas, ASCII commas, or line breaks: one version bump
       * for N appended `{ name }`
       * skills. Names are trimmed and deduped server-side against the STORED document (and within the batch);
       * an all-duplicate batch is a no-op that bumps nothing.
       */
      kind: "bulk-add-skills";
      names: readonly string[];
    };

export type EntrySaveOutcome =
  | { ok: true; version: number; noop?: true }
  | { conflict: true }
  | { fieldErrors: Array<{ path: string; message: string; code?: string }> }
  | { signedOut: true };

function sectionArrayOf(doc: Record<string, unknown>, section: EntrySectionName): unknown[] {
  const value = doc[section];
  return Array.isArray(value) ? [...value] : [];
}

/**
 * A delete addresses its target by VALUE: the entry deep-equal to the client's
 * snapshot. `index` is only a proximity hint for duplicate entries (nearest
 * wins; ties take the smaller index), so an initial apply and a rebase resolve
 * by the same rule and a shifted array can never yield a different entry.
 */
function nearestDeepEqualIndex(
  entries: readonly unknown[],
  snapshot: Record<string, unknown>,
  hint: number,
): number | null {
  let best: number | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    if (!deepEqualJson(entries[index], snapshot)) continue;
    if (best === null || Math.abs(index - hint) < Math.abs(best - hint)) best = index;
  }
  return best;
}

/**
 * Apply the change to a plain-JSON copy of the stored document. Returns the
 * raw document for the canonical re-parse, or "noop" when there is nothing to
 * write (an all-duplicate bulk skill batch, or a delete whose target no longer
 * exists — the intent is already met).
 */
function applyToDoc(resume: unknown, change: EntryChange): Record<string, unknown> | "noop" {
  const doc = { ...(resume as Record<string, unknown>) };
  if (change.kind === "basics") {
    doc.basics = change.basics;
    return doc;
  }
  if (change.kind === "bulk-add-skills") {
    const skillEntries = sectionArrayOf(doc, "skills");
    // Dedupe on THE skill fold (normalizeSkillTerm), not the raw spelling:
    // the write contract rejects fold duplicates, so a case/width/
    // kana respelling of a stored skill is a duplicate here, and an in-batch
    // fold collision keeps only its first spelling.
    const existing = new Set(
      skillEntries
        .map((entry) => (entry as { name?: unknown }).name)
        .filter((n): n is string => typeof n === "string")
        .map(normalizeSkillTerm),
    );
    let added = false;
    for (const raw of change.names) {
      const name = raw.trim();
      if (name === "") continue;
      const key = normalizeSkillTerm(name);
      if (existing.has(key)) continue;
      existing.add(key);
      skillEntries.push({ name });
      added = true;
    }
    if (!added) return "noop";
    doc.skills = skillEntries;
    return doc;
  }
  const entries = sectionArrayOf(doc, change.section);
  if (change.kind === "delete") {
    const target = nearestDeepEqualIndex(entries, change.snapshot, change.index);
    // Already gone (or edited into something else): deleting nothing keeps
    // the "never delete a changed entry" guard AND makes the delete idempotent.
    if (target === null) return "noop";
    entries.splice(target, 1);
    doc[change.section] = entries;
    return doc;
  }
  if (change.insert) {
    entries.splice(Math.min(change.index, entries.length), 0, change.entry);
  } else if (change.index >= entries.length) {
    entries.push(change.entry);
  } else {
    // Edit: carry over every non-exposed stored field; exposed fields come
    // from the submission alone (absent = cleared by the user).
    const stored = entries[change.index] as Record<string, unknown>;
    const exposed: readonly string[] = ENTRY_SECTIONS[change.section];
    const carried = Object.fromEntries(
      Object.entries(stored).filter(([key]) => !exposed.includes(key)),
    );
    entries[change.index] = { ...carried, ...change.entry };
  }
  doc[change.section] = entries;
  return doc;
}

/** A JSON value with every empty string dropped, as the profile forms send it. */
function withoutEmpty(value: unknown): unknown {
  if (value === "") return undefined;
  if (Array.isArray(value)) return value.map(withoutEmpty);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, child]) => [key, withoutEmpty(child)] as const)
        .filter(([, child]) => child !== undefined),
    );
  }
  return value;
}

/**
 * The basics the form's save leaves on the latest basics: every field the
 * form changed from what it opened on, over the latest value of every other
 * field. A field the form changed that the latest basics also changed, to a
 * different value, is a collision nobody may settle silently.
 */
function mergeOpenedBasics(
  latest: Record<string, unknown>,
  base: Record<string, unknown>,
  submitted: Record<string, unknown>,
): Record<string, unknown> | "conflict" {
  // The form drops empty strings (nested ones too) before it sends, while
  // what it opened on and the stored basics may keep them: an empty string
  // and an absent value are the same "nothing written" here.
  const same = (a: unknown, b: unknown) => deepEqualJson(withoutEmpty(a), withoutEmpty(b));
  const merged = { ...latest };
  for (const key of new Set([...Object.keys(base), ...Object.keys(submitted)])) {
    if (same(submitted[key], base[key])) continue;
    const changedElsewhere = !same(latest[key], base[key]);
    if (changedElsewhere && !same(latest[key], submitted[key])) return "conflict";
    if (submitted[key] === undefined) delete merged[key];
    else merged[key] = submitted[key];
  }
  return merged;
}

type OpenedEdit =
  | (Extract<EntryChange, { kind: "basics" }> & { base: Record<string, unknown> })
  | (Extract<EntryChange, { kind: "upsert" }> & { snapshot: Record<string, unknown> });

function isOpenedEdit(change: EntryChange): change is OpenedEdit {
  if (change.kind === "basics") return change.base !== undefined;
  return change.kind === "upsert" && !change.insert && change.snapshot !== undefined;
}

/** An opened edit, settled on the document read under the lock. */
function settleOpenedEdit(latest: CandidateProfile, change: OpenedEdit): LatestEntryDecision {
  const doc = latest as unknown as Record<string, unknown>;
  if (change.kind === "basics") {
    const basics = mergeOpenedBasics(
      (doc.basics ?? {}) as Record<string, unknown>,
      change.base,
      change.basics,
    );
    return basics === "conflict" ? { conflict: true } : { change: { kind: "basics", basics } };
  }
  const target = nearestDeepEqualIndex(
    sectionArrayOf(doc, change.section),
    change.snapshot,
    change.index,
  );
  if (target === null) return { conflict: true };
  return {
    change: {
      kind: "upsert",
      section: change.section,
      index: target,
      entry: change.entry,
      insert: false,
    },
  };
}

/**
 * Load, apply, and save with a single conflict retry:
 * every write sends the ONE touched section through `saveProfileSections`
 * with an expectedVersion. The choke re-checks the version inside its
 * transaction, so when it matches, the merge base IS the document the
 * caller read — the carry-over and delete guards computed here stay sound —
 * and the choke's own re-parse rejects an invalid merge with zero writes.
 */
export async function applyEntryChange(
  personId: string,
  change: EntryChange,
  expectedVersion: number,
  operation?: object,
): Promise<EntrySaveOutcome> {
  const attempt = async (record: {
    resume: unknown;
    version: number;
  }): Promise<EntrySaveOutcome> => {
    const raw = applyToDoc(record.resume, change);
    // Nothing to write, so nothing bumps the version. Only the delete path
    // reports `noop` outward (the client skips its undo toast on it).
    if (raw === "noop") {
      return change.kind === "delete"
        ? { ok: true, version: record.version, noop: true }
        : { ok: true, version: record.version };
    }
    const touched =
      change.kind === "basics"
        ? "basics"
        : change.kind === "bulk-add-skills"
          ? "skills"
          : change.section;
    // The entry arrays are raw JSON rebuilt from the stored document plus the
    // submission; the runtime guard is the choke's safeParse of the MERGED
    // document (invalid → zero-write fieldErrors below), so this assertion
    // only bridges the static type.
    const sections = { [touched]: raw[touched] } as CandidateProfileSections;
    const saved = await saveProfileSections({
      personId,
      sections,
      expectedVersion: record.version,
      operation,
    });
    if ("conflict" in saved) return { conflict: true };
    if ("invalid" in saved) return { fieldErrors: [...saved.issues] };
    // The person vanished between the caller's read and the choke's write —
    // use the same sign-out surface as the loadProfile-null path below.
    if ("notFound" in saved) return { signedOut: true };
    return { ok: true, version: saved.version };
  };

  // What the form opened on stands in for the version: the edit is settled
  // on the latest document under the lock, so it needs neither the version
  // check nor the retry.
  if (isOpenedEdit(change)) {
    return applyEntryChangeToLatest(personId, (latest) => settleOpenedEdit(latest, change));
  }
  let record = await loadProfile(personId);
  if (record === null) return { signedOut: true };
  if (record.version === expectedVersion) {
    const first = await attempt(record);
    if (!("conflict" in first)) return first;
    record = await loadProfile(personId);
    if (record === null) return { signedOut: true };
  }
  // The one retry: re-apply the same change to the latest document.
  return attempt(record);
}

/** What a writer decides once it sees the document under the lock. */
export type LatestEntryDecision =
  | { change: Extract<EntryChange, { kind: "upsert" | "basics" }> }
  /** The document already holds what the writer came to write. */
  | { unchanged: true }
  /** The change no longer fits this document: write nothing, answer as a conflict. */
  | { conflict: true };

/**
 * Save a change built from the document the choke reads under the person's
 * row lock, so a save that committed a moment earlier is part of what the
 * change is built on. `decide` is synchronous and reads no database — the
 * lock is held while it runs. Entry carry-over is {@link applyEntryChange}'s
 * own (`applyToDoc`), and so is the outcome vocabulary; there is no retry,
 * because nothing can land between the read and the write.
 */
export async function applyEntryChangeToLatest(
  personId: string,
  decide: (latest: CandidateProfile) => LatestEntryDecision,
  operation?: object,
): Promise<EntrySaveOutcome> {
  let decision: LatestEntryDecision | null = null;
  const saved = await saveProfileSections({
    personId,
    edit: (latest) => {
      decision = decide(latest);
      if (!("change" in decision)) return null;
      const raw = applyToDoc(latest, decision.change);
      if (raw === "noop") return null;
      const touched = decision.change.kind === "basics" ? "basics" : decision.change.section;
      // Raw JSON rebuilt from the stored document — the runtime guard is the
      // choke's safeParse of the merged document (the applyEntryChange posture).
      return { [touched]: raw[touched] } as CandidateProfileSections;
    },
    operation,
    source: "import",
  });
  if ("conflict" in saved) return { conflict: true };
  if ("invalid" in saved) return { fieldErrors: [...saved.issues] };
  if ("notFound" in saved) return { signedOut: true };
  const settled = decision as LatestEntryDecision | null;
  if (settled !== null && "conflict" in settled) return { conflict: true };
  return settled !== null && "unchanged" in settled
    ? { ok: true, version: saved.version, noop: true }
    : { ok: true, version: saved.version };
}

export type AppendFactOutcome =
  | { ok: true; version: number }
  | { refused: "no_work_entry" | "invalid" | "conflict" }
  | { signedOut: true };

/**
 * Append one line of fact to the profile's single free-text target:
 * `work[0].summary` (the first array entry is the top UI entry)
 * or `basics.summary`. Load → append → save the ONE touched section through
 * `saveProfileSections` (→ the `saveCandidateProfileSections` choke: version
 * re-check, re-parse, reindex enqueue — no new write surface), re-applying to
 * the latest document exactly once on a version conflict (the
 * {@link applyEntryChange} shape). The caller validates `text` (trim, 1–200)
 * BEFORE calling; `no_work_entry` is the race defence for a work append whose
 * entries vanished after the form rendered.
 */
export async function appendProfileFact(
  personId: string,
  input: { section: "work" | "basics"; text: string },
): Promise<AppendFactOutcome> {
  const appended = (existing: unknown): string =>
    typeof existing === "string" && existing !== "" ? `${existing}\n${input.text}` : input.text;
  const attempt = async (record: {
    resume: unknown;
    version: number;
  }): Promise<AppendFactOutcome | { conflict: true }> => {
    const doc = record.resume as Record<string, unknown>;
    let sections: CandidateProfileSections;
    if (input.section === "work") {
      const entries = Array.isArray(doc.work) ? [...(doc.work as unknown[])] : [];
      const head = entries[0] as Record<string, unknown> | undefined;
      if (head === undefined) return { refused: "no_work_entry" };
      entries[0] = { ...head, summary: appended(head.summary) };
      // Raw JSON rebuilt from the stored document — the runtime guard is the
      // choke's safeParse of the merged document (the applyEntryChange posture).
      sections = { work: entries } as CandidateProfileSections;
    } else {
      const basics = { ...(doc.basics as Record<string, unknown>) };
      sections = {
        basics: { ...basics, summary: appended(basics.summary) },
      } as CandidateProfileSections;
    }
    const saved = await saveProfileSections({
      personId,
      sections,
      expectedVersion: record.version,
    });
    if ("conflict" in saved) return { conflict: true };
    // The append preserves any stored name. An invalid write here is a caller error, so
    // sending the candidate to the name field would be misleading.
    if ("invalid" in saved) return { refused: "invalid" };
    if ("notFound" in saved) return { signedOut: true };
    return { ok: true, version: saved.version };
  };

  let record = await loadProfile(personId);
  if (record === null) return { signedOut: true };
  const first = await attempt(record);
  if (!("conflict" in first)) return first;
  record = await loadProfile(personId);
  if (record === null) return { signedOut: true };
  // The one retry: re-append onto the latest document.
  const second = await attempt(record);
  return "conflict" in second ? { refused: "conflict" } : second;
}

/** Parse a form field as a plain JSON object (not array/null) or fail. */
export function parseJsonObject(raw: FormDataEntryValue | null): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const value: unknown = JSON.parse(raw);
    const isNotPlainObject = value === null || typeof value !== "object" || Array.isArray(value);
    if (isNotPlainObject) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}
