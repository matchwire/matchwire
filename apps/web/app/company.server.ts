import {
  CompanyProfileRefusedError,
  getCompanyProfileRecord,
  getDb,
  saveCompanyProfile,
} from "@matchwire/db";
import {
  COMPANY_PROFILE_VERSION,
  type CompanyFact,
  type CompanyLink,
  type CompanyProfile,
  companyProfileSchema,
  type DisclosureContext,
  normalizeForIdentity,
  normalizeLinkUrl,
} from "@matchwire/schema";

/**
 * Server-side company-page data access (ADR-0077): the `/company` route's
 * loader/action call the choke pair (`getCompanyProfileRecord` /
 * `saveCompanyProfile`) through these helpers — nothing else touches
 * `organization_profiles`. Every mutation is a server-side
 * read-modify-write over the WHOLE document: re-read the current
 * profile, apply one intent-sized patch, prune empties (the
 * nonempty-optional posture), `companyProfileSchema.parse`, save. The
 * client never posts the full document — cross-section overwrite width
 * stays one intent. Rows are addressed by index. The page the person
 * edits carries the document version its loader read, every write hands it
 * to the choke as `expectedVersion`, and a save over a version that moved
 * since (another tab, another staff member, the employer MCP) is the typed
 * `conflict` with zero writes — the job brief's optimistic lock on the
 * company document, the person's input left in their open form. The version
 * alone does not hold a stale form back for long: the page hands every send
 * the version of its latest read, and it reads again without a reload. So
 * the two forms that REPLACE content — the introduction and a fact's edit —
 * also send the content they opened on, and a write whose target reads
 * otherwise by now is the same `conflict` (D-429). The
 * organization's legal title is NOT here — renaming stays
 * `org.server.ts`'s `renameOrg`.
 */

/** The editable working shape — empties spelled as null/[] for the UI. */
interface CompanyDoc {
  intro: string | null;
  facts: CompanyFact[];
  links: CompanyLink[];
}

export interface CompanyDocState {
  /** Whether the `organization_profiles` row exists for empty-house rendering. */
  exists: boolean;
  /** The document's optimistic-lock version; 0 while no row exists. */
  version: number;
  doc: CompanyDoc;
}

export async function loadCompanyDoc(context: DisclosureContext): Promise<CompanyDocState> {
  const record = await getCompanyProfileRecord(getDb(), context);
  const profile = record?.profile ?? null;
  return {
    exists: record !== null,
    version: record?.version ?? 0,
    doc: {
      intro: profile?.intro ?? null,
      facts: [...(profile?.facts ?? [])],
      links: [...(profile?.links ?? [])],
    },
  };
}

/** Prune empties → parse (reject = no write). */
function pruneToProfile(doc: CompanyDoc): CompanyProfile {
  const intro = doc.intro?.trim() ?? "";
  return companyProfileSchema.parse({
    schemaVersion: COMPANY_PROFILE_VERSION,
    ...(intro === "" ? {} : { intro }),
    ...(doc.facts.length === 0 ? {} : { facts: doc.facts }),
    ...(doc.links.length === 0 ? {} : { links: doc.links }),
  });
}

type CompanyMutationError =
  /** Zod refusal (over-length, malformed URL, …) — reject = no write. */
  | "invalid"
  /** Index no longer names a row (deleted concurrently) — no write. */
  | "not_found"
  /** A row with the same `normalizeForIdentity` label key exists — no write. */
  | "duplicate"
  /**
   * The document's version moved since the page read it, or the content an
   * open form replaces is no longer what the form opened on — no write.
   */
  | "conflict";

export type CompanyMutationResult<T = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; error: CompanyMutationError };

const INVALID = { ok: false, error: "invalid" } as const;
const NOT_FOUND = { ok: false, error: "not_found" } as const;
const DUPLICATE = { ok: false, error: "duplicate" } as const;
const CONFLICT = { ok: false, error: "conflict" } as const;

/**
 * Label duplicate detection compares `normalizeForIdentity` keys (the shared
 * same-entity fold — case, width, and whitespace respellings are one label)
 * and never rewrites the stored value. `exceptIndex` is the row being edited:
 * a save that keeps its own key stays legal even while other rows hold the
 * same key (pre-guard duplicates must remain editable).
 */
function labelKeyTaken(
  rows: ReadonlyArray<{ label: string }>,
  label: string,
  exceptIndex?: number,
): boolean {
  const key = normalizeForIdentity(label);
  return rows.some((row, at) => at !== exceptIndex && normalizeForIdentity(row.label) === key);
}

function isZodError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as Error).name === "ZodError";
}

/**
 * The one read-modify-write runner every intent composes. `expectedVersion`
 * is the version the person's page read; the patch is applied to the
 * current document and the choke refuses the write when the version moved
 * in between (`conflict`), so a stale tab never overwrites a newer save.
 */
async function mutate<T>(
  context: DisclosureContext,
  expectedVersion: number,
  patch: (doc: CompanyDoc) => CompanyMutationResult<T>,
): Promise<CompanyMutationResult<T>> {
  const { doc, version } = await loadCompanyDoc(context);
  // The read above already shows the move: refuse before patching rather
  // than let the choke's row lock find it — same answer, no wasted parse.
  if (version !== expectedVersion) return CONFLICT;
  const patched = patch(doc);
  if (!patched.ok) return patched;
  let profile: CompanyProfile;
  try {
    profile = pruneToProfile(doc);
  } catch (error) {
    if (isZodError(error)) return INVALID;
    throw error;
  }
  try {
    await saveCompanyProfile(getDb(), context, { profile, expectedVersion });
  } catch (error) {
    if (error instanceof CompanyProfileRefusedError) return CONFLICT;
    throw error;
  }
  return patched;
}

/** Line breaks as stored: a form POST carries CRLF — one stored form. */
const toStoredBreaks = (text: string): string => text.replace(/\r\n?/g, "\n");

/**
 * A trimmed empty value drops `intro` from the document (nonempty-optional). Line breaks are normalized to LF
 * (form POST carries CRLF — one stored form). `openedIntro` is the
 * introduction the form opened on (empty while there was none): when the
 * current one reads otherwise — under the folding a save applies — the form
 * would replace text its writer never saw, and nothing is written. A send
 * without it is judged by the version alone.
 */
export async function saveIntro(
  context: DisclosureContext,
  input: { intro: string; expectedVersion: number; openedIntro?: string },
): Promise<CompanyMutationResult> {
  return await mutate(context, input.expectedVersion, (doc): CompanyMutationResult => {
    if (
      input.openedIntro !== undefined &&
      toStoredBreaks(doc.intro ?? "").trim() !== toStoredBreaks(input.openedIntro).trim()
    ) {
      return CONFLICT;
    }
    doc.intro = toStoredBreaks(input.intro);
    return { ok: true };
  });
}

/** A fact is its label and its value — nothing else (D-156). */
export interface FactInput {
  label: string;
  value: string;
}

function toFact(input: FactInput): CompanyFact {
  return { label: input.label.trim(), value: input.value.trim() };
}

export async function addFact(
  context: DisclosureContext,
  input: FactInput & { expectedVersion: number },
): Promise<CompanyMutationResult> {
  return await mutate(context, input.expectedVersion, (doc): CompanyMutationResult => {
    const fact = toFact(input);
    if (labelKeyTaken(doc.facts, fact.label)) return DUPLICATE;
    doc.facts.push(fact);
    return { ok: true };
  });
}

/**
 * `opened` is the row the edit form opened on. A fact is addressed by
 * position, so the row there now may hold another value, or be another fact
 * altogether: either way the form would replace content its writer never
 * saw, and nothing is written. A send without it is judged by the version
 * alone.
 */
export async function updateFact(
  context: DisclosureContext,
  input: FactInput & { index: number; expectedVersion: number; opened?: FactInput },
): Promise<CompanyMutationResult> {
  return await mutate(context, input.expectedVersion, (doc): CompanyMutationResult => {
    const current = doc.facts[input.index];
    if (input.index < 0 || current === undefined) return NOT_FOUND;
    if (input.opened !== undefined) {
      // Folded as the introduction's compare is: a posted break is CRLF.
      const read = (text: string): string => toStoredBreaks(text).trim();
      if (
        read(current.label) !== read(input.opened.label) ||
        read(current.value) !== read(input.opened.value)
      ) {
        return CONFLICT;
      }
    }
    const fact = toFact(input);
    // Self-key exception: a save keeping its own key passes even while other
    // rows hold the same key, so a pre-guard duplicate row stays editable.
    if (
      normalizeForIdentity(fact.label) !== normalizeForIdentity(current.label) &&
      labelKeyTaken(doc.facts, fact.label, input.index)
    ) {
      return DUPLICATE;
    }
    doc.facts[input.index] = fact;
    return { ok: true };
  });
}

/** Save immediately and return the deleted row plus its original index for undo. */
export async function deleteFact(
  context: DisclosureContext,
  input: { index: number; expectedVersion: number },
): Promise<CompanyMutationResult<{ deleted: CompanyFact; index: number }>> {
  return await mutate(
    context,
    input.expectedVersion,
    (doc): CompanyMutationResult<{ deleted: CompanyFact; index: number }> => {
      const deleted = doc.facts[input.index];
      if (input.index < 0 || deleted === undefined) return NOT_FOUND;
      doc.facts.splice(input.index, 1);
      return { ok: true, deleted, index: input.index };
    },
  );
}

/**
 * Reinsert at the original index, or append when it exceeds the current length.
 * Deliberately not duplicate-guarded: undoing a deletion must always put the
 * just-deleted row back, even while a fold-equal sibling remains.
 */
export async function restoreFact(
  context: DisclosureContext,
  input: FactInput & { index: number; expectedVersion: number },
): Promise<CompanyMutationResult> {
  return await mutate(context, input.expectedVersion, (doc): CompanyMutationResult => {
    if (input.index < 0) return NOT_FOUND;
    doc.facts.splice(Math.min(input.index, doc.facts.length), 0, toFact(input));
    return { ok: true };
  });
}

/**
 * The route has already validated HTTPS. The row's face is derived from the
 * URL, so the contract's required label is filled with the host and the
 * duplicate key is the normalized URL (the candidate editor's key): two URLs
 * on one host are two links, one URL spelled twice is one.
 */
export async function addLink(
  context: DisclosureContext,
  input: { url: string; expectedVersion: number },
): Promise<CompanyMutationResult> {
  return await mutate(context, input.expectedVersion, (doc): CompanyMutationResult => {
    const url = input.url.trim();
    const key = normalizeLinkUrl(url);
    if (doc.links.some((link) => normalizeLinkUrl(link.url) === key)) return DUPLICATE;
    doc.links.push({ label: new URL(url).host, url });
    return { ok: true };
  });
}

export async function deleteLink(
  context: DisclosureContext,
  input: { index: number; expectedVersion: number },
): Promise<CompanyMutationResult> {
  return await mutate(context, input.expectedVersion, (doc): CompanyMutationResult => {
    const isLinkNotFound = input.index < 0 || input.index >= doc.links.length;
    if (isLinkNotFound) return NOT_FOUND;
    doc.links.splice(input.index, 1);
    return { ok: true };
  });
}
