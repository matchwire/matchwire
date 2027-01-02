import { createSoftRateLimit } from "./rate-limit-fail-open.server";
import {
  createImportSources,
  deleteImportSource,
  getMaterialDisclosureOverviewForPerson,
  grantMaterialShare,
  ImportSourceRefusedError,
  linkOrTextMaterialSpec,
  listImportSources,
  lookupSkillTermDisplays,
  MaterialConsentRefusedError,
  type MaterialConsentRefusalReason,
  type NewImportSourceSpec,
  type ProfileImportSource,
  resolveImportDraftEntries,
  retryImportSource,
  setMaterialDisclosurePolicy,
  withdrawMaterialShare,
} from "@matchwire/db";
import {
  type CandidateProfile,
  computeImportReview,
  ENTRY_SECTION_FIELDS,
  ENTRY_SECTIONS_ORDER,
  type EntrySection,
  type EntrySectionEntry,
  fromJsonResume,
  hasStoredImportOriginal,
  isDeliverableMaterial,
  IMPORT_JSON_RESUME_MAX_BYTES,
  IMPORT_LABEL_ENTRY_KEY,
  IMPORT_NAME_ENTRY_KEY,
  IMPORT_STORED_OBJECT_KEY_PREFIX,
  IMPORT_SUMMARY_ENTRY_KEY,
  IMPORT_URL_ENTRY_KEY,
  type ImportFragment,
  importEntryKey,
  importLinkEntryKey,
  importFragmentEntryCount,
  type ImportReview,
  type ImportReviewSourceInput,
  type ImportSourceErrorCode,
  isSameEntity,
  linkUrlToSocialProfile,
  MATERIAL_DOWNLOAD_TTL_S,
  MATERIAL_THUMBNAIL_URL_TTL_S,
  type MaterialDisclosurePolicy,
  mergeComplementaryEntry,
  normalizeSkillTerm,
  pastedTextLabel,
  profileToImportFragment,
  reviewFieldText,
  sameUuid,
} from "@matchwire/schema";
import { getDb } from "@matchwire/db";
import { deleteFile, getDownloadUrl, isStorageConfigured, uploadFile } from "@matchwire/storage";
import type { TFunction } from "i18next";
import { z } from "zod";
import {
  IMPORT_DOCUMENT_MAX_BYTES,
  IMPORT_SOURCES_MAX_PER_REQUEST,
  importDocumentContentType,
  importDocumentExtension,
  importFileKind,
  type StagedImportFile,
} from "./lib/import-documents";
import { deepEqualJson } from "./lib/deep-equal-json";
import { applyEntryChangeToLatest, type LatestEntryDecision } from "./profile-entries.server";
import { loadProfile } from "./profile.server";

/**
 * The import tray's server tier handles file/URL/paste registration, the tray + one-review loader projection, and the
 * review's apply/dismiss verbs. Every profile write goes through `applyEntryChangeToLatest` (→ the ONE
 * `saveCandidateProfile` choke — reindex and talent-pool rules ride its transaction); every tray write goes
 * through the `profile-import-sources.ts` choke. This module owns only composition.
 *
 * An apply reads the profile twice. The first read, before any lock, answers what the request may ask for:
 * a card that does not stand, or a key or a chosen source outside what was presented, refuses there as
 * invalid. What is written is built from the second read — the document the save choke holds under the
 * person's row lock — so a save that committed between the two is kept, not written over. When the apply
 * no longer fits that document it writes nothing and answers as a conflict; when the document already
 * holds the value it writes nothing and answers as applied. The consumption record is written after the
 * save commits, in its own transaction.
 *
 * The apply verbs recompute everything from STORED drafts — the client sends keys and chosen field names, never
 * entry values — so a forged submission cannot smuggle content that no drafted source contains; the one
 * exception is "edit and apply", which uses the normal `upsert-entry` path and re-parses against the canonical schema
 * anyway).
 */

/** Maximum number of sources one request may register — the staging face reads the same number. */
export { IMPORT_SOURCES_MAX_PER_REQUEST };
/** Ref prefix of a source row that names no stored object. */
const IMPORT_INLINE_REF_PREFIX = "inline:";
/** JSON Resume size cap (1 MB — a resume document is small text). */
export const IMPORT_FILE_MAX_BYTES = IMPORT_JSON_RESUME_MAX_BYTES;

/** Allow 20 registrations per five minutes per person; skip softly without Redis. */
const checkImportRateLimit = createSoftRateLimit({
  requests: 20,
  window: "5 m",
  prefix: "mw:rl:import",
});

// --- Loader projection -----------------------------------------------------

export interface ImportTraySourceView {
  id: string;
  kind: ProfileImportSource["kind"];
  label: string;
  status: ProfileImportSource["status"];
  /** Worker stage while `processing`; null outside processing (and on pre-stage rows). */
  stage: ProfileImportSource["stage"];
  error: ProfileImportSource["error"];
  /** Draft entries grown from this source (0 until drafted). */
  draftCount: number;
  /** Entries already applied or dismissed in reviews. */
  resolvedCount: number;
  /**
   * Nonzero visible entry-section counts in review order — the JSON Resume
   * card's badge row. Decoration for the shelf, never a matching input.
   */
  sectionCounts: { section: EntrySection; count: number }[];
  /** Registration instant (ISO) — the shelf card's import date. */
  createdAt: string;
  /** Presigned GET for a `ready` thumbnail; null = file-kind icon fallback. */
  thumbnailUrl: string | null;
  /** The original URL for `url` rows (the card's open target); null otherwise. */
  url: string | null;
  /** A stored original exists and is reachable — the card offers open and download actions. */
  hasFile: boolean;
  /**
   * The row has something to hand over (`isDeliverableMaterial`), so it takes
   * part in sharing: the card offers the response-policy choice. Storage-blind,
   * unlike `hasFile` — a paste shares with no object store at all.
   */
  canShare: boolean;
  /** The material's folded disclosure state (ADR-0159): policy + explicit per-company shares. */
  disclosure: MaterialDisclosureView;
}

/** The card's disclosure block payload (ADR-0159). */
export interface MaterialDisclosureView {
  policy: MaterialDisclosurePolicy;
  /** Explicit share standings, name-sorted; `withdrawn` rows stay listed for re-grant. */
  shares: { organizationId: string; organizationName: string; state: "granted" | "withdrawn" }[];
}

export interface ImportTrayView {
  sources: ImportTraySourceView[];
  /** Present only when at least one unresolved draft entry exists. */
  review: ImportReview | null;
  /** Banner numbers: N drafts (news + conflicts) / M conflicting fields. */
  reviewCounts: { drafts: number; conflicts: number };
  /**
   * Community-vocabulary spelling alignments for NEW skill drafts:
   * `entryKey → skill_terms.display`, present only where the draft name's
   * `normalizeSkillTerm` key matches an at-threshold aggregate row AND the
   * stored display differs from the draft's verbatim spelling. Decoration for
   * the review card's one-click suggestion — never applied automatically, and
   * never written into stored drafts.
   */
  skillAlignments: Record<string, string>;
  /** `queued|processing` rows exist — the client polls while true. */
  hasPending: boolean;
  storageConfigured: boolean;
}

/** Per-section entry counts (zeroes dropped) in review order — the shelf card's badges. */
function sectionCountsOf(fragment: ImportFragment): { section: EntrySection; count: number }[] {
  return ENTRY_SECTIONS_ORDER.flatMap((section) => {
    const count = fragment[section]?.length ?? 0;
    return count === 0 ? [] : [{ section, count }];
  });
}

/** The S3 keys one row owns: its stored original (when file-backed) + its thumbnail. */
function materialObjectKeys(row: { ref: string; thumbnailRef: string | null }): string[] {
  return [
    ...(hasStoredImportOriginal(row.ref) ? [row.ref] : []),
    ...(row.thumbnailRef === null ? [] : [row.thumbnailRef]),
  ];
}

/** Storage seams for the shelf's read/delete paths; production uses the real client. */
export interface MaterialStorageDeps {
  storageConfigured?: () => boolean;
  /** Presigned-GET issuer (defaults to `getDownloadUrl`). */
  presignUrl?: typeof getDownloadUrl;
  /** Object delete (defaults to `deleteFile`, idempotent). */
  deleteObject?: (key: string) => Promise<void>;
}

/**
 * The shelf's per-row projection: the rail fields plus the material verbs'
 * inputs — import date, the `ready` thumbnail's presigned URL (TTL
 * {@link MATERIAL_THUMBNAIL_URL_TTL_S}; anything else falls back to the
 * file-kind icon), the original URL for `url` rows, and whether a stored
 * original is reachable (storage-less installs keep the whole shelf on
 * icons + metadata, verbs hidden).
 */
export async function materialViewOf(
  row: ProfileImportSource,
  deps: MaterialStorageDeps = {},
  disclosure: MaterialDisclosureView = { policy: "private", shares: [] },
): Promise<ImportTraySourceView> {
  const fragment = row.draft?.fragment ?? null;
  const { thumbnailUrl, hasFile } = await materialFileFacets(row, deps);
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    status: row.status,
    stage: row.stage,
    error: row.error,
    draftCount: fragment === null ? 0 : importFragmentEntryCount(fragment),
    resolvedCount: row.draft === null ? 0 : Object.keys(row.draft.resolved).length,
    sectionCounts: fragment === null ? [] : sectionCountsOf(fragment),
    createdAt: row.createdAt.toISOString(),
    thumbnailUrl,
    // A registration-refused URL row keeps an empty ref (no coordinate), so
    // the card gets no open target — its label still shows the typed string.
    url: row.kind === "url" && row.ref !== "" ? row.ref : null,
    hasFile,
    canShare: isDeliverableMaterial(row),
    disclosure,
  };
}

/**
 * The two file facets a material's visual needs, derived ONCE for every
 * surface that draws one (the shelf card and the /privacy ① preview): the `ready` thumbnail's
 * presigned URL (TTL
 * {@link MATERIAL_THUMBNAIL_URL_TTL_S}; anything else is the icon fallback)
 * and whether a stored original is reachable. Storage-less installs get
 * `null`/`false` — icons and metadata, no file verbs.
 */
export async function materialFileFacets(
  row: Pick<ProfileImportSource, "ref" | "thumbnailRef" | "thumbnailStatus">,
  deps: MaterialStorageDeps = {},
): Promise<{ thumbnailUrl: string | null; hasFile: boolean }> {
  const storageConfigured = (deps.storageConfigured ?? isStorageConfigured)();
  const presignUrl = deps.presignUrl ?? getDownloadUrl;
  return {
    thumbnailUrl:
      storageConfigured && row.thumbnailStatus === "ready" && row.thumbnailRef !== null
        ? await presignUrl(row.thumbnailRef, MATERIAL_THUMBNAIL_URL_TTL_S)
        : null,
    hasFile: storageConfigured && hasStoredImportOriginal(row.ref),
  };
}

/**
 * The review-read alignment join: collect the non-empty
 * `normalizeSkillTerm` keys of the review's NEW skill drafts, resolve them
 * against the community aggregate in ONE `lookupSkillTermDisplays` call (the
 * k-threshold lives in that read's WHERE), and keep only "key matches AND the
 * stored display differs verbatim". Conflicts and every other section stay
 * out by construction — the walk reads `review.news` alone.
 */
async function skillAlignmentsOf(review: ImportReview): Promise<Record<string, string>> {
  const skillNews = review.news.flatMap((entry) => {
    if (entry.section !== "skills") return [];
    const name = (entry.entry as { name?: unknown }).name;
    if (typeof name !== "string") return [];
    const normalized = normalizeSkillTerm(name);
    if (normalized === "") return [];
    return [{ entryKey: entry.entryKey, name, normalized }];
  });
  const displays = await lookupSkillTermDisplays(getDb(), [
    ...new Set(skillNews.map((entry) => entry.normalized)),
  ]);
  const alignments: Record<string, string> = {};
  for (const entry of skillNews) {
    const display = displays.get(entry.normalized);
    if (display === undefined || display === entry.name) continue;
    alignments[entry.entryKey] = display;
  }
  return alignments;
}

export async function loadImportTray(
  personId: string,
  resume: CandidateProfile,
  deps: MaterialStorageDeps = {},
): Promise<ImportTrayView> {
  const rows = await listImportSources(getDb(), personId);
  const disclosureOverview = await getMaterialDisclosureOverviewForPerson(getDb(), personId);
  const review = computeImportReview(resume, reviewSourcesOf(rows));
  const hasReview =
    review.news.length > 0 ||
    review.conflicts.length > 0 ||
    review.summary !== null ||
    review.label !== null ||
    review.name !== null ||
    review.url !== null ||
    review.links.length > 0 ||
    review.unclassified.length > 0;
  return {
    sources: await Promise.all(
      rows.map((row) =>
        materialViewOf(
          row,
          deps,
          disclosureOverview?.get(row.id) ?? { policy: "private", shares: [] },
        ),
      ),
    ),
    review: hasReview ? review : null,
    skillAlignments: hasReview ? await skillAlignmentsOf(review) : {},
    reviewCounts: {
      drafts:
        review.news.length +
        review.conflicts.length +
        (review.summary === null ? 0 : 1) +
        (review.label === null ? 0 : 1) +
        (review.name === null ? 0 : 1) +
        (review.url === null ? 0 : 1) +
        review.links.length +
        review.unclassified.length,
      conflicts: review.conflicts.length,
    },
    hasPending: rows.some((row) => row.status === "queued" || row.status === "processing"),
    storageConfigured: (deps.storageConfigured ?? isStorageConfigured)(),
  };
}

/**
 * The open/download target of one material's stored original: a presigned
 * GET (TTL {@link MATERIAL_DOWNLOAD_TTL_S}; `download` adds an attachment
 * disposition under the row's display label). Null — one indistinguishable
 * not-found — for a missing row, another person's row (the person-scoped
 * predicate), a row without a stored object, and storage-less installs.
 */
export async function resolveMaterialFileUrl(
  personId: string,
  sourceId: string,
  options: { download?: boolean } = {},
  deps: MaterialStorageDeps = {},
): Promise<string | null> {
  const storageConfigured = deps.storageConfigured ?? isStorageConfigured;
  if (!storageConfigured()) return null;
  const rows = await listImportSources(getDb(), personId);
  const row = rows.find((candidate) => candidate.id === sourceId);
  if (row === undefined || !hasStoredImportOriginal(row.ref)) return null;
  const presignUrl = deps.presignUrl ?? getDownloadUrl;
  return await presignUrl(
    row.ref,
    MATERIAL_DOWNLOAD_TTL_S,
    options.download === true ? { attachmentFilename: row.label } : {},
  );
}

// --- Registration ----------------------------------------------------------

export type RegisterImportsResult =
  | {
      ok: true;
      registered: number;
      /** Every created row id, in submission order — failed rows included, so positional callers stay aligned. */
      ids: string[];
      /** The rows born `failed` at registration (a subset of `ids`), with their closed-vocabulary codes. */
      failures: Array<{ id: string; error: ImportSourceErrorCode }>;
    }
  // Batch-level refusals only: the caps and the rate gate can create no rows,
  // and a blank-only paste is a forged shape (the rail cannot stage one).
  | { ok: false; error: "empty" | "too_many" | "rate_limited" | "blank_paste" };

export interface RegisterImportsInput {
  urls: string[];
  /**
   * Staged files: JSON Resume (`.json`, read as UTF-8) and the document
   * formats (`.pdf`/`.docx`/`.txt`/`.md`, stored as the bytes they are — the
   * worker re-decodes text formats itself). Each is read only when it is
   * stored, and one at a time.
   */
  files: StagedImportFile[];
  /**
   * Files the submission carried past the batch count: the body reader keeps
   * none of them, only their number, and they count toward the batch.
   */
  filesBeyondBatch?: number;
  /** Staged pasted texts — always registrable, storage or not. */
  pastes?: string[];
}

export interface RegisterImportsDeps {
  upload?: typeof uploadFile;
  storageConfigured?: () => boolean;
}

function pushUrlSpecs(input: RegisterImportsInput, specs: NewImportSourceSpec[]) {
  for (const url of input.urls) {
    const built = linkOrTextMaterialSpec({ kind: "url", url });
    specs.push(
      built.ok ? built.spec : { kind: "url", ref: "", label: url, error: "unfetchable_url" },
    );
  }
}

interface StagedFileVerdict {
  file: StagedImportFile;
  kind: "file_json_resume" | "file_document";
  error?: ImportSourceErrorCode;
}

/**
 * Judge each staged file on its name and its counted size alone; nothing is
 * read here. Format first, then a file that counts no bytes, then the
 * ceiling: an empty file is never read or stored, with object storage or
 * without, so no original that holds nothing reaches the shelf or a company.
 */
function stagedFileVerdicts(input: RegisterImportsInput, useStorage: boolean): StagedFileVerdict[] {
  return input.files.map((file) => stagedFileVerdict(file, useStorage));
}

function stagedFileVerdict(file: StagedImportFile, useStorage: boolean): StagedFileVerdict {
  const kind = importFileKind(file.name);
  if (kind === null) return { file, kind: "file_document", error: "unsupported_format" };
  if (file.size === 0) return { file, kind, error: "no_extractable_content" };
  if (kind === "file_json_resume") {
    return file.size > IMPORT_FILE_MAX_BYTES
      ? { file, kind, error: "content_too_large" }
      : { file, kind };
  }
  // Documents require S3: the worker re-reads bytes by key, so there is
  // no synchronous direct-parse path (bytes must never ride the request
  // or the queue — and .txt/.md still need the async LLM structuring).
  // Without storage, documents fail as unsupported here — the file seat
  // turns them away by name before the send, so this answers a page that
  // did not ask.
  if (!useStorage) return { file, kind, error: "unsupported_format" };
  return file.size > IMPORT_DOCUMENT_MAX_BYTES
    ? { file, kind, error: "content_too_large" }
    : { file, kind };
}

/** The spec of a file that registers as a `failed` row: it names no stored object. */
function failedFileSpec(
  verdict: StagedFileVerdict,
  error: ImportSourceErrorCode,
): NewImportSourceSpec {
  return {
    kind: verdict.kind,
    ref: `${IMPORT_INLINE_REF_PREFIX}${verdict.file.name}`,
    label: verdict.file.name,
    error,
  };
}

/**
 * Read one file that passed its verdict and turn it into its spec: stored
 * under the person's key space, or — JSON Resume without object storage —
 * parsed here into an already-drafted row. The bytes are local to this call,
 * so they are let go before the next file is read.
 */
async function storedFileSpec(
  personId: string,
  verdict: StagedFileVerdict,
  useStorage: boolean,
  upload: typeof uploadFile,
): Promise<NewImportSourceSpec> {
  const { file, kind } = verdict;
  let bytes: Uint8Array;
  try {
    bytes = await file.read();
  } catch {
    // A file that cannot be read back fails its own row, like a thrown
    // upload: nothing of it was stored, and its siblings register on.
    return failedFileSpec(verdict, "upload_failed");
  }
  // The counted size is what the verdict judged; a reader that hands over
  // nothing, or more than it counted, is held to the same verdict.
  if (bytes.byteLength === 0) return failedFileSpec(verdict, "no_extractable_content");
  const ceiling = kind === "file_document" ? IMPORT_DOCUMENT_MAX_BYTES : IMPORT_FILE_MAX_BYTES;
  if (bytes.byteLength > ceiling) return failedFileSpec(verdict, "content_too_large");
  if (kind === "file_json_resume" && !useStorage) {
    try {
      const fragment = profileToImportFragment(
        fromJsonResume(JSON.parse(new TextDecoder().decode(bytes))),
      );
      return {
        kind,
        ref: `${IMPORT_INLINE_REF_PREFIX}${file.name}`,
        label: file.name,
        draft: { fragment, resolved: {} },
      };
    } catch {
      return failedFileSpec(verdict, "invalid_json_resume");
    }
  }
  // Key hygiene: the display name is user-controlled — only its basename
  // (path separators stripped) enters the person-scoped key. The
  // fallback keeps the real extension: the worker dispatches extraction on it.
  const fallbackName =
    kind === "file_document"
      ? `resume${importDocumentExtension(file.name) ?? ".pdf"}`
      : "resume.json";
  const safeName =
    file.name
      .split(/[/\\]/)
      .pop()
      ?.replace(/[^\w.-]/g, "_") || fallbackName;
  const key = `${IMPORT_STORED_OBJECT_KEY_PREFIX}${personId}/${safeName}`;
  try {
    // A document is stored as the bytes it is and read back by key (no
    // draft: the worker grows it); JSON Resume is stored as its UTF-8 text.
    const uploaded =
      kind === "file_document"
        ? await upload(
            key,
            bytes,
            importDocumentContentType(file.name),
            "profile_import_sources.ref",
          )
        : await upload(
            key,
            new TextDecoder().decode(bytes),
            "application/json",
            "profile_import_sources.ref",
          );
    return { kind, ref: uploaded.key, label: file.name };
  } catch {
    // The bytes were never stored — an `inline:` ref names no object, so
    // nothing orphans.
    return failedFileSpec(verdict, "upload_failed");
  }
}

/**
 * Persist every received source, judging each one on its own: a source that
 * fails its per-item gate (unguardable URL, over-ceiling paste or file, a
 * file that holds nothing, unreadable or unsupported format, a thrown
 * upload) becomes a `failed` row with a closed-vocabulary code instead of
 * costing its siblings the batch —
 * the tray's failure chips carry the breakdown. Only the batch-level gates
 * (`empty` / `too_many` / `rate_limited`) still refuse the whole submission,
 * plus the blank-only paste the rail cannot stage (a forged shape). Files:
 * with storage, upload → `queued` row (the worker re-reads by key); without
 * storage, parse synchronously → an already-`drafted` row so the tray/review
 * UX stays identical.
 */
export async function registerImports(
  personId: string,
  input: RegisterImportsInput,
  deps: RegisterImportsDeps = {},
): Promise<RegisterImportsResult> {
  const storageConfigured = deps.storageConfigured ?? isStorageConfigured;
  const pastes = input.pastes ?? [];
  const total =
    input.urls.length + input.files.length + (input.filesBeyondBatch ?? 0) + pastes.length;
  if (total === 0) return { ok: false, error: "empty" };
  if (total > IMPORT_SOURCES_MAX_PER_REQUEST) return { ok: false, error: "too_many" };
  if (!(await checkImportRateLimit(personId))) {
    return { ok: false, error: "rate_limited" };
  }

  const specs: NewImportSourceSpec[] = [];

  // URLs and pastes go through the shared validator in the tray choke's own
  // module (`linkOrTextMaterialSpec`): same guard, same ceiling, same derived
  // label as every other face. A refused source registers as a born-failed
  // spec — the label keeps the user-recognizable string, while the ref stays
  // empty: a refused URL is no coordinate, and storing the raw string would
  // let a forged "imports/…" value read as a stored-object key downstream.
  pushUrlSpecs(input, specs);

  for (const paste of pastes) {
    const built = linkOrTextMaterialSpec({ kind: "pasted_text", content: paste });
    if (built.ok) {
      specs.push(built.spec);
      continue;
    }
    if (built.reason === "blank_paste") return { ok: false, error: "blank_paste" };
    specs.push({
      kind: "pasted_text",
      ref: "",
      label: pastedTextLabel(paste),
      error: "content_too_large",
    });
  }

  // Files: JSON Resume in any environment, plus documents
  // (.pdf/.docx/.txt/.md) only with S3; the dropzone matches, the server is
  // the real gate. Every file is judged first, on its name and counted size;
  // then, in submission order, each file that passed is read, stored and let
  // go before the next is read. A thrown upload fails ONLY its own row and
  // the siblings register on.
  const useStorage = storageConfigured();
  const upload = deps.upload ?? uploadFile;
  for (const verdict of stagedFileVerdicts(input, useStorage)) {
    specs.push(
      verdict.error === undefined
        ? await storedFileSpec(personId, verdict, useStorage, upload)
        : failedFileSpec(verdict, verdict.error),
    );
  }

  const rows = await createImportSources(getDb(), {
    personId,
    sources: specs,
    // The thumbnail lane needs somewhere to store its render — the same
    // storage gate that admits document uploads.
    thumbnails: useStorage,
  });
  return {
    ok: true,
    registered: rows.length,
    ids: rows.map((row) => row.id),
    failures: rows.flatMap((row) =>
      row.status === "failed" && row.error !== null ? [{ id: row.id, error: row.error }] : [],
    ),
  };
}

/** Why a file sent as an answer was not registered: a source's own code, or the rate gate. */
export type AnswerFileRefusal = ImportSourceErrorCode | "rate_limited";

export type RegisterAnswerFileResult =
  | { ok: true; id: string }
  | { ok: false; error: AnswerFileRefusal };

/**
 * Whether a file can be sent as an answer here: only where object storage is
 * configured. The faces that ask read this to decide whether to draw a file
 * input, and {@link registerAnswerFile} refuses by the same reading.
 */
export function canAnswerWithFile(deps: Pick<RegisterImportsDeps, "storageConfigured"> = {}) {
  return (deps.storageConfigured ?? isStorageConfigured)();
}

/**
 * Register the one file a person sends as their answer to a request, from the
 * face that asked — or refuse it and leave no row. The gates are
 * {@link registerImports}' own (the rate gate, the verdict on name and size,
 * the read and the store); the difference is what a refusal leaves behind.
 * The shelf's own import keeps a refused file as a `failed` row, because the
 * person put it on the shelf and reads the reason there. An answer's file was
 * never put on the shelf: the asking face says the reason, and a row would be
 * one the person can only delete.
 *
 * Without object storage no file can be handed to a company — an original
 * has nowhere to be kept — so a file that passed its verdict is refused as
 * `upload_failed` before it is read: the shelf's own import would read a
 * JSON Resume into a drafted row here, and an answer must not start an
 * import the person did not ask for. The verdict is the one a deployment
 * with storage gives, so the name and the size are still judged first.
 */
export async function registerAnswerFile(
  personId: string,
  file: StagedImportFile,
  deps: RegisterImportsDeps = {},
): Promise<RegisterAnswerFileResult> {
  if (!(await checkImportRateLimit(personId))) return { ok: false, error: "rate_limited" };
  const verdict = stagedFileVerdict(file, true);
  if (verdict.error !== undefined) return { ok: false, error: verdict.error };
  if (!canAnswerWithFile(deps)) return { ok: false, error: "upload_failed" };
  const spec = await storedFileSpec(personId, verdict, true, deps.upload ?? uploadFile);
  if (spec.error !== undefined) return { ok: false, error: spec.error };
  const [row] = await createImportSources(getDb(), {
    personId,
    sources: [spec],
    thumbnails: true,
  });
  return row === undefined ? { ok: false, error: "upload_failed" } : { ok: true, id: row.id };
}

/**
 * The batch-level registration refusal → catalog message (keys carry the
 * explicit ns). Per-source failures never reach this banner — they persist as
 * `failed` rows and speak through the tray's failure chips.
 */
export function registerImportErrorLabel(t: TFunction, result: RegisterImportsResult): string {
  if (result.ok) return "";
  return t(`profile:import.formError.${result.error}`);
}

/**
 * Re-run one failed row (no file re-selection). False when the choke refused —
 * a non-failed row, another person's row, or a missing one.
 */
export async function retryFailedImportSource(
  personId: string,
  sourceId: string,
): Promise<boolean> {
  return (await retryImportSource(getDb(), { personId, sourceId })) !== null;
}

export type RemoveImportSourceResult =
  | { ok: true }
  | { ok: false; error: "storage_unconfigured" | "object_delete_failed" };

/**
 * Delete the original and thumbnail before deleting the database row. If storage fails,
 * keep the row so the person can retry without orphaning an object.
 */
export async function removeImportSource(
  personId: string,
  sourceId: string,
  deps: MaterialStorageDeps = {},
): Promise<RemoveImportSourceResult> {
  const rows = await listImportSources(getDb(), personId);
  const row = rows.find((candidate) => sameUuid(candidate.id, sourceId));
  // Already gone (double submit, another tab): the delete's outcome stands.
  if (row === undefined) return { ok: true };
  const keys = materialObjectKeys(row);
  const deleteObject = deps.deleteObject ?? deleteFile;
  if (keys.length > 0) {
    if (!(deps.storageConfigured ?? isStorageConfigured)()) {
      return { ok: false, error: "storage_unconfigured" };
    }
    try {
      for (const key of keys) {
        await deleteObject(key);
      }
    } catch {
      return { ok: false, error: "object_delete_failed" };
    }
  }
  const deleted = await deleteImportSource(getDb(), { personId, sourceId: row.id });
  // The read above is a snapshot: a thumbnail that settled BETWEEN it and
  // the row delete would stay. The choke returns the row it deleted — delete
  // any key that appeared since. Best-effort by construction: the row is
  // already gone, so a file that stays is one no row names.
  if (deleted !== null) {
    for (const key of materialObjectKeys(deleted)) {
      if (keys.includes(key)) continue;
      try {
        await deleteObject(key);
      } catch {
        // The worker's nightly `storage:sweep_unnamed_files` deletes it —
        // never a user-facing failure.
      }
    }
  }
  return { ok: true };
}

// --- Review apply / dismiss ------------------------------------------------

/**
 * One per-field value choice, by REFERENCE: the holder that drafted
 * the chosen value, never the value itself — the server re-reads the value
 * from that holder's stored draft, so a choice outside the presented options
 * has no spelling that reaches the document.
 */
export interface ImportFieldPick {
  field: string;
  sourceId: string;
  entryKey: string;
}

export type ImportApplyItem =
  | { kind: "new"; sourceId: string; entryKey: string; picks?: ImportFieldPick[] }
  | {
      kind: "conflict";
      sourceId: string;
      entryKey: string;
      index: number;
      takeFields: string[];
      picks?: ImportFieldPick[];
    };

const importFieldPickSchema = z.strictObject({
  // The longest exposed field name is 14 chars; 64 is headroom, not meaning.
  field: z.string().min(1).max(64),
  sourceId: z.uuid(),
  // section + identity-normalized value tuple, every member under the profile
  // string ceilings — 2048 bounds the wire without ever cutting a real key.
  entryKey: z.string().min(1).max(2048),
});

/** Forged shapes return 400 at the route: strict, bounded, and identifier-only. */
export const importApplyItemsSchema = z
  .array(
    z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("new"),
        sourceId: z.uuid(),
        entryKey: z.string().min(1),
        picks: z.array(importFieldPickSchema).max(20).optional(),
      }),
      z.strictObject({
        kind: z.literal("conflict"),
        sourceId: z.uuid(),
        entryKey: z.string().min(1),
        index: z.number().int().min(0),
        takeFields: z.array(z.string().min(1)).max(20),
        picks: z.array(importFieldPickSchema).max(20).optional(),
      }),
    ]),
  )
  .min(1)
  .max(100);

export const importDismissItemsSchema = z
  .array(
    z.strictObject({
      sourceId: z.uuid(),
      entryKeys: z.array(z.string().min(1)).min(1).max(100),
    }),
  )
  .min(1)
  .max(50);

export type ImportApplyOutcome =
  | { ok: true; version: number; applied: number }
  | { conflict: true }
  | { fieldErrors: Array<{ path: string; message: string }> }
  | { invalid: true };

interface DraftLookup {
  section: EntrySection;
  entry: EntrySectionEntry;
}

/** entryKey → draft entry, over one source's stored fragment. */
function draftEntriesByKey(fragment: ImportFragment): Map<string, DraftLookup> {
  const map = new Map<string, DraftLookup>();
  for (const section of ENTRY_SECTIONS_ORDER) {
    for (const entry of fragment[section] ?? []) {
      const key = importEntryKey(section, entry as never);
      if (!map.has(key)) map.set(key, { section, entry: entry as EntrySectionEntry });
    }
  }
  return map;
}

/** One stored, unresolved draft folded into a review card (source × key). */
interface StoredHolder {
  sourceId: string;
  entryKey: string;
  section: EntrySection;
  entry: EntrySectionEntry;
}

/** Rows in the review's canonical order (sourceId ascending). */
function canonicalRows(rows: readonly ProfileImportSource[]): ProfileImportSource[] {
  return [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Every source's unresolved draft holding `entryKey` — a news card's holder set. */
function unresolvedHoldersOfKey(
  rows: readonly ProfileImportSource[],
  entryKey: string,
): StoredHolder[] {
  const holders: StoredHolder[] = [];
  for (const row of canonicalRows(rows)) {
    if (row.draft === null || row.draft.resolved[entryKey] !== undefined) continue;
    const lookup = draftEntriesByKey(row.draft.fragment).get(entryKey);
    if (lookup === undefined) continue;
    holders.push({ sourceId: row.id, entryKey, section: lookup.section, entry: lookup.entry });
  }
  return holders;
}

/**
 * Every unresolved draft (source × key) matching one CURRENT entry — a
 * conflict card's holder set, by the same entity rule the review used, so the
 * pairs an apply/dismiss consumes are exactly the card the reviewer saw.
 */
function unresolvedHoldersMatching(
  rows: readonly ProfileImportSource[],
  section: EntrySection,
  currentEntry: EntrySectionEntry,
): StoredHolder[] {
  const holders: StoredHolder[] = [];
  for (const row of canonicalRows(rows)) {
    if (row.draft === null) continue;
    for (const [entryKey, lookup] of draftEntriesByKey(row.draft.fragment)) {
      const isNotConflictHolder =
        lookup.section !== section ||
        row.draft.resolved[entryKey] !== undefined ||
        !isSameEntity(section, currentEntry, lookup.entry);
      if (isNotConflictHolder) continue;
      holders.push({ sourceId: row.id, entryKey, section, entry: lookup.entry });
    }
  }
  return holders;
}

function exposedValues(section: EntrySection, entry: Record<string, unknown>) {
  const exposed: Record<string, unknown> = {};
  for (const field of ENTRY_SECTION_FIELDS[section]) {
    const value = entry[field];
    if (value !== undefined) exposed[field] = value;
  }
  return exposed;
}

/**
 * Whether the document already holds what a news card writes, by the review's
 * own rule for a draft it shows no card for: some entry of the section is the
 * same entity and carries every drafted field. Each entry is asked alone — the
 * review matches a draft to the FIRST same entity, and a different entry of
 * the same company and start month may stand before the one this card wrote.
 */
function documentHoldsEntry(
  latest: CandidateProfile,
  section: EntrySection,
  entry: Record<string, unknown>,
): boolean {
  const drafted = [{ sourceId: "", label: "", fragment: { [section]: [entry] } as ImportFragment }];
  return ((latest[section] ?? []) as readonly unknown[]).some((held) => {
    const review = computeImportReview({ ...latest, [section]: [held] }, drafted);
    return review.news.length === 0 && review.conflicts.length === 0;
  });
}

function recordHoldersApplied(
  holders: StoredHolder[],
  resolvedBySource: Map<string, Record<string, "applied">>,
) {
  for (const holder of holders) {
    const forSource = resolvedBySource.get(holder.sourceId) ?? {};
    forSource[holder.entryKey] = "applied";
    resolvedBySource.set(holder.sourceId, forSource);
  }
}

/**
 * Apply review outcomes: news append at the tail (the card's merged entry,
 * with any per-field pick resolved from the CHOSEN holder's stored draft) —
 * unless the document under the lock already holds that entry
 * ({@link documentHoldsEntry}), where nothing is written and the card is
 * consumed as applied, so the same apply arriving twice, or sent again after
 * a refusal, adds one entry;
 * conflicts re-submit the entry the save choke holds under its lock at the
 * card's index — refused as a conflict when that is no longer the drafted
 * entity, or when a taken field holds a value written since this request's
 * own read — with ONLY the taken/picked fields overridden (non-exposed fields
 * carry over inside `applyEntryChangeToLatest`; a no-change compose writes
 * nothing — no idle version bump). Sequential on purpose: one review, N
 * entry-unit writes, and an item refused midway leaves the earlier ones
 * saved and consumed. Consumption follows the CARD, not the item: every holder of the card —
 * same-key siblings and same-entity
 * drafts alike — is consumed into its own `draft.resolved` as `applied`, so
 * no sibling source resurfaces the claim the reviewer just settled.
 */
export async function applyImportEntries(
  personId: string,
  items: readonly ImportApplyItem[],
  expectedVersion: number,
  operation?: object,
): Promise<ImportApplyOutcome> {
  const resolvedBySource = new Map<string, Record<string, "applied">>();
  const outcome = await applyImportItems(
    personId,
    items,
    expectedVersion,
    resolvedBySource,
    operation,
  );
  // Whatever the answer: a refusal midway still records the cards saved before it.
  for (const [sourceId, entries] of resolvedBySource) {
    try {
      await resolveImportDraftEntries(getDb(), { personId, sourceId, entries });
    } catch (error) {
      // A row deleted mid-review loses only its bookkeeping, never the save.
      if (!(error instanceof ImportSourceRefusedError)) throw error;
    }
  }
  return outcome;
}

/** The items in order, stopping at the first refusal; `resolvedBySource` collects the cards saved so far. */
async function applyImportItems(
  personId: string,
  items: readonly ImportApplyItem[],
  expectedVersion: number,
  resolvedBySource: Map<string, Record<string, "applied">>,
  operation?: object,
): Promise<ImportApplyOutcome> {
  if (items.length === 0) return { invalid: true };
  const rows = await listImportSources(getDb(), personId);
  const bySource = new Map(rows.map((row) => [row.id, row]));

  let version = expectedVersion;
  let applied = 0;

  for (const item of items) {
    const source = bySource.get(item.sourceId);
    if (source === undefined || source.draft === null) return { invalid: true };
    const lookup = draftEntriesByKey(source.draft.fragment).get(item.entryKey);
    if (lookup === undefined) return { invalid: true };
    if (source.draft.resolved[item.entryKey] !== undefined) continue; // already consumed
    const allowed: readonly string[] = ENTRY_SECTION_FIELDS[lookup.section];

    let holders: StoredHolder[];
    let decide: (latest: CandidateProfile) => LatestEntryDecision;
    if (item.kind === "new") {
      holders = unresolvedHoldersOfKey(rows, item.entryKey);
      const merged = mergeComplementaryEntry(
        lookup.section,
        holders.map((holder) => holder.entry) as never[],
      ) as Record<string, unknown>;
      for (const pick of item.picks ?? []) {
        // A news card folds ONE key, and its options are that key's holders —
        // a pick outside them names a value never presented, so it 400s.
        if (pick.entryKey !== item.entryKey || !allowed.includes(pick.field)) {
          return { invalid: true };
        }
        const holder = holders.find((candidate) => candidate.sourceId === pick.sourceId);
        if (holder === undefined || reviewFieldText(holder.entry, pick.field) === undefined) {
          return { invalid: true };
        }
        merged[pick.field] = (holder.entry as Record<string, unknown>)[pick.field];
      }
      decide = (latest) =>
        documentHoldsEntry(latest, lookup.section, merged)
          ? { unchanged: true }
          : {
              change: {
                kind: "upsert",
                section: lookup.section,
                index: Number.MAX_SAFE_INTEGER,
                entry: merged,
                insert: false,
              },
            };
    } else {
      if (
        !Number.isInteger(item.index) ||
        item.index < 0 ||
        !item.takeFields.every((field) => allowed.includes(field))
      )
        return { invalid: true };
      const record = await loadProfile(personId);
      if (record === null) return { invalid: true };
      const currentEntries = (record.resume[lookup.section] ?? []) as ReadonlyArray<
        Record<string, unknown>
      >;
      const current = currentEntries[item.index];
      if (current === undefined) return { conflict: true };
      // Stale-review guard (judge finding): the index came from a review of an EARLIER document version. If the
      // entry at that index is no longer the same entity (another tab/agent shifted the array), refuse as a
      // conflict instead of composing draft fields onto a stranger. Preserving manual input is this window's
      // core guarantee.
      if (!isSameEntity(lookup.section, current as EntrySectionEntry, lookup.entry)) {
        return { conflict: true };
      }
      holders = unresolvedHoldersMatching(rows, lookup.section, current as EntrySectionEntry);
      const draftEntry = lookup.entry as Record<string, unknown>;
      // The fields this card takes, in the order they override one another.
      const taken: Array<[field: string, value: unknown]> = [];
      for (const field of item.takeFields) {
        const value = draftEntry[field];
        if (value === undefined) continue;
        taken.push([field, value]);
      }
      for (const pick of item.picks ?? []) {
        if (!allowed.includes(pick.field)) return { invalid: true };
        const holder = holders.find(
          (candidate) =>
            candidate.sourceId === pick.sourceId && candidate.entryKey === pick.entryKey,
        );
        if (holder === undefined || reviewFieldText(holder.entry, pick.field) === undefined) {
          return { invalid: true };
        }
        taken.push([pick.field, (holder.entry as Record<string, unknown>)[pick.field]]);
      }
      decide = (latest) => {
        // The same guard again, on the document the write lands on: a save that committed since the read
        // above may have shifted the array, and the taken fields belong on the drafted entity alone.
        const entry = ((latest[lookup.section] ?? []) as ReadonlyArray<Record<string, unknown>>)[
          item.index
        ];
        if (
          entry === undefined ||
          !isSameEntity(lookup.section, entry as EntrySectionEntry, lookup.entry)
        ) {
          return { conflict: true };
        }
        const shown = exposedValues(lookup.section, entry);
        const overrides = Object.fromEntries(taken);
        // A taken field replaces the value the card showed beside it — not one written since.
        const writtenSince = Object.entries(overrides).some(
          ([field, value]) =>
            !deepEqualJson(entry[field], current[field]) && !deepEqualJson(entry[field], value),
        );
        if (writtenSince) return { conflict: true };
        const composed = { ...shown, ...overrides };
        // Confirm the current value: nothing to write except the consumption record.
        if (deepEqualJson(composed, shown)) return { unchanged: true };
        return {
          change: {
            kind: "upsert",
            section: lookup.section,
            index: item.index,
            entry: composed,
            insert: false,
          },
        };
      };
    }

    const outcome = await applyEntryChangeToLatest(personId, decide, operation);
    if ("conflict" in outcome) return { conflict: true };
    if ("fieldErrors" in outcome) return { fieldErrors: outcome.fieldErrors };
    if ("signedOut" in outcome) {
      return { invalid: true };
    }
    version = outcome.version;
    if (outcome.noop !== true) applied += 1;
    recordHoldersApplied(holders, resolvedBySource);
  }
  return { ok: true, version, applied };
}

/** Exclude entries — consumption only; the document is untouched by construction. */
export async function dismissImportEntries(
  personId: string,
  items: ReadonlyArray<{ sourceId: string; entryKeys: string[] }>,
): Promise<void> {
  for (const item of items) {
    if (item.entryKeys.length === 0) continue;
    try {
      await resolveImportDraftEntries(getDb(), {
        personId,
        sourceId: item.sourceId,
        entries: Object.fromEntries(item.entryKeys.map((key) => [key, "dismissed" as const])),
      });
    } catch (error) {
      if (!(error instanceof ImportSourceRefusedError)) throw error;
    }
  }
}

/**
 * The chosen value of one basics card: the client names a HOLDING
 * source, never a value — the value is read back from the card's own
 * `values`, so a choice outside the presented options refuses as invalid.
 * No choice = the card's canonical default.
 */
function chosenBasicsValue(
  card: { draftValue: string; values: Array<{ value: string; sourceIds: string[] }> },
  chosenSourceId: string | undefined,
): string | null {
  if (chosenSourceId === undefined) return card.draftValue;
  const match = card.values.find((value) => value.sourceIds.includes(chosenSourceId));
  return match === undefined ? null : match.value;
}

export interface ImportCardChoice {
  personId: string;
  chosenSourceId?: string;
}

/** The stored drafts as the review reads them. */
function reviewSourcesOf(rows: readonly ProfileImportSource[]): ImportReviewSourceInput[] {
  return rows.flatMap((row) =>
    row.draft === null
      ? []
      : [
          {
            sourceId: row.id,
            label: row.label,
            fragment: row.draft.fragment,
            resolved: row.draft.resolved,
          },
        ],
  );
}

type BasicsCardField = "summary" | "label" | "name" | "url";

function basicsText(resume: CandidateProfile, field: BasicsCardField): string {
  return (resume.basics[field] ?? "").trim();
}

/**
 * Apply one basics card: recompute it from STORED drafts (the client sends no values — at most a holding
 * source naming the chosen option) and refuse as invalid when no card stands or the choice is
 * outside it. The write is decided on the document under the save's lock: the card is computed again
 * there, and the one field is replaced on THAT document's basics when the card still offers the chosen
 * value over the same text this request read. A field that already holds the value is left as it is and
 * answers as applied; anything else is a conflict.
 */
async function applyImportBasicsCard(
  field: BasicsCardField,
  { personId, chosenSourceId }: ImportCardChoice,
): Promise<
  | { ok: true; version: number; value: string; sourceIds: string[] }
  | Exclude<ImportApplyOutcome, { ok: true }>
> {
  const record = await loadProfile(personId);
  if (record === null) return { invalid: true };
  const sources = reviewSourcesOf(await listImportSources(getDb(), personId));
  const card = computeImportReview(record.resume, sources)[field];
  if (card === null) return { invalid: true };
  const value = chosenBasicsValue(card, chosenSourceId);
  if (value === null) return { invalid: true };

  const seen = basicsText(record.resume, field);
  const outcome = await applyEntryChangeToLatest(personId, (latest) => {
    const standing = computeImportReview(latest, sources)[field];
    const offered = standing?.values.some((option) => option.value === value) ?? false;
    if (offered && basicsText(latest, field) === seen) {
      return { change: { kind: "basics", basics: { ...latest.basics, [field]: value } } };
    }
    return basicsText(latest, field) === value ? { unchanged: true } : { conflict: true };
  });
  if ("conflict" in outcome) return { conflict: true };
  if ("fieldErrors" in outcome) return { fieldErrors: outcome.fieldErrors };
  if ("signedOut" in outcome) return { invalid: true };
  return { ok: true, version: outcome.version, value, sourceIds: card.sourceIds };
}

/**
 * Apply the ONE self-introduction draft: write `basics.summary` through
 * {@link applyImportBasicsCard}, and consume the draft on EVERY holding source — a per-source consumption
 * would resurface the card from the next source. Refuses as invalid when no card stands (already resolved,
 * current summary non-empty).
 */
export async function applyImportSummary(choice: ImportCardChoice): Promise<ImportApplyOutcome> {
  const outcome = await applyImportBasicsCard("summary", choice);
  if (!("ok" in outcome)) return outcome;
  await resolveAppliedImportSummary(choice.personId, outcome.sourceIds);
  return { ok: true, version: outcome.version, applied: 1 };
}

/**
 * Consume the summary draft as applied on every holding source — shared by the direct apply above and the
 * "edit and apply" save through the basics editor. A row deleted mid-review loses only its bookkeeping.
 */
export async function resolveAppliedImportSummary(
  personId: string,
  sourceIds: readonly string[],
): Promise<void> {
  for (const sourceId of sourceIds) {
    await resolveAppliedImportEntry(personId, sourceId, IMPORT_SUMMARY_ENTRY_KEY);
  }
}

/**
 * Apply the ONE headline draft — the label mirror of `applyImportSummary`: write `basics.label`
 * through {@link applyImportBasicsCard}, and consume the draft on EVERY holding source. Refuses as invalid
 * when no card stands (already resolved, or no drafted headline differs from the current one).
 */
export async function applyImportLabel(choice: ImportCardChoice): Promise<ImportApplyOutcome> {
  const outcome = await applyImportBasicsCard("label", choice);
  if (!("ok" in outcome)) return outcome;
  await resolveAppliedImportLabel(choice.personId, outcome.sourceIds);
  return { ok: true, version: outcome.version, applied: 1 };
}

/**
 * Consume the headline draft as applied on every holding source — shared by the direct apply above and
 * the "edit and apply" save through the basics editor.
 */
export async function resolveAppliedImportLabel(
  personId: string,
  sourceIds: readonly string[],
): Promise<void> {
  for (const sourceId of sourceIds) {
    await resolveAppliedImportEntry(personId, sourceId, IMPORT_LABEL_ENTRY_KEY);
  }
}

/**
 * The direct name apply reports the value it wrote so the route action can fire the auth `user.name`
 * one-way sync without a second review recomputation; failures keep the shared vocabulary.
 */
export type ImportApplyNameOutcome =
  | { ok: true; version: number; applied: number; name: string }
  | { conflict: true }
  | { fieldErrors: Array<{ path: string; message: string }> }
  | { invalid: true };

/**
 * Apply the ONE name draft — the name mirror of `applyImportSummary`: write `basics.name` through
 * {@link applyImportBasicsCard} (whose save also syncs `persons.name`), and consume the draft on EVERY
 * holding source. Refuses as invalid when no card stands (already resolved, or the current name is
 * non-empty — fill-the-blank only).
 */
export async function applyImportName(choice: ImportCardChoice): Promise<ImportApplyNameOutcome> {
  const outcome = await applyImportBasicsCard("name", choice);
  if (!("ok" in outcome)) return outcome;
  await resolveAppliedImportName(choice.personId, outcome.sourceIds);
  return { ok: true, version: outcome.version, applied: 1, name: outcome.value };
}

/**
 * Consume the name draft as applied on every holding source — shared by the direct apply above and
 * the "edit and apply" save through the basics editor.
 */
export async function resolveAppliedImportName(
  personId: string,
  sourceIds: readonly string[],
): Promise<void> {
  for (const sourceId of sourceIds) {
    await resolveAppliedImportEntry(personId, sourceId, IMPORT_NAME_ENTRY_KEY);
  }
}

/**
 * Apply the ONE link draft — the url mirror of `applyImportSummary`: write `basics.url` through
 * {@link applyImportBasicsCard} (`location`/`profiles` and every other basics field stay as the save's own
 * read holds them), and consume the draft on EVERY holding source. Refuses as invalid when no card stands
 * (already resolved, the current url is non-empty — fill-the-blank only — or every draft duplicates an
 * existing link).
 */
export async function applyImportUrl(choice: ImportCardChoice): Promise<ImportApplyOutcome> {
  const outcome = await applyImportBasicsCard("url", choice);
  if (!("ok" in outcome)) return outcome;
  await resolveAppliedImportUrl(choice.personId, outcome.sourceIds);
  return { ok: true, version: outcome.version, applied: 1 };
}

/**
 * Apply ONE drafted `basics.profiles` link: recompute the review from STORED drafts, find the
 * standing link card by its sentinel entryKey — the client names the card, never a URL value, so a key
 * outside the presented cards refuses as invalid (the reference-passing contract) — and consume
 * the card on EVERY holding source. The write is decided on the document under the save's lock: while the
 * card still stands there, the `parseLinkUrl`-derived socialProfile row goes at the tail of THAT
 * document's `profiles`; a document that already keeps the link there is left as it is and answers as
 * applied; anything else is a conflict.
 */
export async function applyImportLink(
  personId: string,
  entryKey: string,
): Promise<ImportApplyOutcome> {
  const record = await loadProfile(personId);
  if (record === null) return { invalid: true };
  const sources = reviewSourcesOf(await listImportSources(getDb(), personId));
  const card = computeImportReview(record.resume, sources).links.find(
    (candidate) => candidate.entryKey === entryKey,
  );
  if (card === undefined) return { invalid: true };
  const profileRow = linkUrlToSocialProfile(card.draftValue);
  if (profileRow === null) return { invalid: true };

  const outcome = await applyEntryChangeToLatest(personId, (latest) => {
    const kept = latest.basics.profiles ?? [];
    const standing = computeImportReview(latest, sources).links.some(
      (candidate) => candidate.entryKey === entryKey,
    );
    if (standing) {
      return {
        change: { kind: "basics", basics: { ...latest.basics, profiles: [...kept, profileRow] } },
      };
    }
    const alreadyKept = kept.some(
      (row) => row.url !== undefined && importLinkEntryKey(row.url) === entryKey,
    );
    return alreadyKept ? { unchanged: true } : { conflict: true };
  });
  if ("conflict" in outcome) return { conflict: true };
  if ("fieldErrors" in outcome) return { fieldErrors: outcome.fieldErrors };
  if ("signedOut" in outcome) return { invalid: true };
  for (const holder of card.holders) {
    try {
      await resolveImportDraftEntries(getDb(), {
        personId,
        sourceId: holder.sourceId,
        entries: { [entryKey]: "applied" },
      });
    } catch (error) {
      // A row deleted mid-review loses only its bookkeeping, never the save.
      if (!(error instanceof ImportSourceRefusedError)) throw error;
    }
  }
  return { ok: true, version: outcome.version, applied: 1 };
}

/**
 * Consume the link draft as applied on every holding source. No editor seam shares this —
 * the links section stays the sole URL editing surface — but the loop mirrors its siblings.
 */
async function resolveAppliedImportUrl(
  personId: string,
  sourceIds: readonly string[],
): Promise<void> {
  for (const sourceId of sourceIds) {
    await resolveAppliedImportEntry(personId, sourceId, IMPORT_URL_ENTRY_KEY);
  }
}

/**
 * Deterministic home-CTA input: does an unresolved summary draft stand for this person right
 * now? Reuses the review computation so the home surface and the rail can never disagree.
 */
export async function hasUnresolvedSummaryDraft(
  personId: string,
  resume: CandidateProfile,
): Promise<boolean> {
  const sources = reviewSourcesOf(await listImportSources(getDb(), personId));
  if (sources.length === 0) return false;
  return computeImportReview(resume, sources).summary !== null;
}

/**
 * "Edit and apply" saved through the normal entry form — record the
 * consumption. An entry-section key is consumed on EVERY source holding it
 * unresolved (a same-key sibling must not resurface the claim the
 * edit just settled); a basics sentinel key sits in no section walk, so the
 * spread finds nothing and the named pair alone is consumed — the basics
 * loops keep their own every-holder contract.
 */
export async function resolveAppliedImportEntry(
  personId: string,
  sourceId: string,
  entryKey: string,
): Promise<void> {
  const rows = await listImportSources(getDb(), personId);
  const holders = unresolvedHoldersOfKey(rows, entryKey);
  const sourceIds = new Set([sourceId, ...holders.map((holder) => holder.sourceId)]);
  for (const holdingSourceId of sourceIds) {
    try {
      await resolveImportDraftEntries(getDb(), {
        personId,
        sourceId: holdingSourceId,
        entries: { [entryKey]: "applied" },
      });
    } catch (error) {
      // A row deleted mid-review loses only its bookkeeping, never the save.
      if (!(error instanceof ImportSourceRefusedError)) throw error;
    }
  }
}
/** One material-disclosure verb outcome: ok, or the choke's typed refusal reason. */
export type MaterialDisclosureChangeResult =
  | { ok: true }
  | { ok: false; error: MaterialConsentRefusalReason };

/**
 * The shelf's disclosure verbs (ADR-0159), session-sourced: the acting person
 * IS the subject (`actorPersonId` = the session's own `personId` — the web
 * tier's second defense under the choke's structural `not_self`). Refusals
 * surface as their typed reason for the shelf's error banner; nothing else
 * is caught.
 */
export async function changeMaterialDisclosure(
  personId: string,
  input:
    | { kind: "policy"; sourceId: string; policy: MaterialDisclosurePolicy }
    | { kind: "grant" | "withdraw"; sourceId: string; granteeOrganizationId: string },
): Promise<MaterialDisclosureChangeResult> {
  try {
    if (input.kind === "policy") {
      await setMaterialDisclosurePolicy(getDb(), {
        personId,
        actorPersonId: personId,
        materialId: input.sourceId,
        policy: input.policy,
      });
    } else {
      const verb = input.kind === "grant" ? grantMaterialShare : withdrawMaterialShare;
      await verb(getDb(), {
        personId,
        actorPersonId: personId,
        materialId: input.sourceId,
        granteeOrganizationId: input.granteeOrganizationId,
      });
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof MaterialConsentRefusedError) {
      return { ok: false, error: error.reason };
    }
    throw error;
  }
}
