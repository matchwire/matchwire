import {
  IMPORT_PASTE_MAX_CHARS,
  type ImportDraftResolution,
  importDraftResolutionSchema,
  importFragmentWriteSchema,
  importPastedContentSchema,
  type ImportSourceDraft,
  importSourceDraftSchema,
  type ImportSourceErrorCode,
  importSourceErrorCodeSchema,
  type ImportSourceKind,
  importSourceKindSchema,
  importSourceThumbnailKind,
  normalizeLinkUrl,
  pastedTextLabel,
  type ImportSourceStage,
  importSourceStageSchema,
  PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
  PROCESS_IMPORT_SOURCE_TASK,
  RENDER_IMPORT_THUMBNAIL_MAX_ATTEMPTS,
  RENDER_IMPORT_THUMBNAIL_TASK,
  STRING_SHORT_MAX_LENGTH,
} from "@matchwire/schema";
import { assertFetchableUrl } from "@matchwire/vc";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { enqueueJobInTx } from "./queue";
import { type ProfileImportSource, persons, profileImportSources } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * The import-tray seam is the only writer of `profile_import_sources`
 * (registered in `CHOKE_WRITE_PROTECTION`, ADR-0101).
 *
 * Two caller classes, two scopes:
 * - **Candidate-facing verbs** (`createImportSources`, `listImportSources`,
 *   `resolveImportDraftEntries`, `deleteImportSource`, `retryImportSource`)
 *   take the OWNING `personId` from the candidate realm session and scope
 *   every predicate to it — the draft is the person's private working state,
 *   never on any disclosure path (`canDisclose` has no route here; the
 *   stored file/paste ORIGINAL's employer-facing path is the ADR-0159 material
 *   gate in `material-disclosure.ts`; URL coordinates ride profile links).
 * - **Worker verbs** (`getImportSourceForProcessing`, the `mark*`
 *   transitions) run from the queue payload, which is IDs ONLY — they address
 *   the row by its id, and can never widen what the candidate verbs wrote.
 *
 * Beside the verbs sits ONE pure helper, {@link linkOrTextMaterialSpec}: the
 * shared validator every face runs a URL or a paste through before
 * registration. It writes nothing and touches no transaction — it exists so
 * the SSRF guard, the paste ceiling, and the derived label are decided once,
 * without a second write path appearing next to the choke.
 *
 * Registration enqueues `profile_import:process_source` for every `queued`
 * row in the same transaction; rows created already
 * `drafted` (the synchronous LAPRAS / S3-degraded JSON paths) enqueue
 * nothing. One row's failure never touches its siblings — status is strictly
 * per row. Every verb runs inside `withTransaction`.
 */

const REFUSAL_MESSAGES = {
  source_not_found: "import source not found for this person",
  no_draft: "import source has no draft to resolve against",
} as const;

export type ImportSourceRefusalReason = keyof typeof REFUSAL_MESSAGES;

export class ImportSourceRefusedError extends Error {
  override name = "ImportSourceRefusedError";
  readonly reason: ImportSourceRefusalReason;
  constructor(reason: ImportSourceRefusalReason) {
    super(REFUSAL_MESSAGES[reason]);
    this.reason = reason;
  }
}

function refuse(reason: ImportSourceRefusalReason): never {
  throw new ImportSourceRefusedError(reason);
}

/** One source to register. A present `draft` means the synchronous path already completed it. */
export interface NewImportSourceSpec {
  kind: ImportSourceKind;
  /** Stored-object key / URL / the fixed string "lapras". Never contents, never a credential; `""` on `pasted_text`. */
  ref: string;
  label: string;
  /** Pasted body — `pasted_text` only (trimmed non-blank, bounded); absent on referenced kinds. */
  content?: string | null;
  draft?: ImportSourceDraft;
  /**
   * Registration-time verdict: the row is born `failed` with this closed-vocabulary
   * code — persisted for the tray's failure chip, with no job, no review seed, and
   * no thumbnail lane. Never combined with `draft`.
   */
  error?: ImportSourceErrorCode;
}

function parseSourceSpec(source: NewImportSourceSpec) {
  const kind = importSourceKindSchema.parse(source.kind);
  const error = source.error === undefined ? null : importSourceErrorCodeSchema.parse(source.error);
  const draft = source.draft === undefined ? null : importSourceDraftSchema.parse(source.draft);
  const isRegistrationFailed = error !== null;
  if (isRegistrationFailed && draft !== null) {
    throw new RangeError("a registration-failed row cannot carry a draft");
  }
  if (kind === "pasted_text") {
    if (source.ref !== "") {
      throw new RangeError("pasted_text rows carry content, never a ref");
    }
    if (isRegistrationFailed) {
      // A born-failed paste stores no body: the content ceiling is the schema's
      // own bound, and re-submission (not a re-run) is the recovery path.
      if (source.content != null) {
        throw new RangeError("registration-failed pasted_text rows never store content");
      }
      return { kind, ref: "", label: source.label, content: null, draft: null, error };
    }
    return {
      kind,
      ref: "",
      label: source.label,
      content: importPastedContentSchema.parse(source.content),
      draft,
      error: null,
    };
  }
  if (source.content != null) {
    throw new RangeError(`${kind} rows carry a ref, never content`);
  }
  return { kind, ref: source.ref, label: source.label, content: null, draft, error };
}

/** A link or a paste, the two source arms that carry no bytes and need no object storage. */
export type LinkOrTextMaterialInput =
  | { kind: "url"; url: string }
  | { kind: "pasted_text"; content: string };

export type LinkMaterialRefusal = "invalid_url";

export type TextMaterialRefusal = "blank_paste" | "paste_too_long";

/** Why a link/paste cannot become a row — the caller's own vocabulary, unchanged since the web form owned it. */
export type LinkOrTextMaterialRefusal = LinkMaterialRefusal | TextMaterialRefusal;

export type LinkOrTextMaterialResult<Refusal extends LinkOrTextMaterialRefusal> =
  | { ok: true; spec: NewImportSourceSpec }
  | { ok: false; reason: Refusal };

/**
 * Build ONE registrable spec from a link or a paste, or say why not. A pure
 * function: no transaction, no storage, no cache, no clock — every caller that
 * accepts a URL or a paste asks THIS for the answer, so the SSRF guard, the
 * CRLF normalization, the paste ceiling, and the derived label cannot drift
 * between the web form and any other face.
 *
 * Deliberately validate-only, never write. {@link createImportSources} stays
 * the module's ONE write choke, and keeping the two apart is what lets a
 * caller validate a whole batch BEFORE uploading anything — the ordering that
 * keeps "one bad URL beside a good file" from leaving an orphaned object
 * behind.
 *
 * The paste arm splits its refusal into the two reasons a caller must
 * distinguish; the surviving content still passes
 * {@link importPastedContentSchema} at write time, and
 * `IMPORT_PASTE_MAX_CHARS` is that schema's own ceiling, so the two cannot
 * disagree about where the boundary is.
 *
 * Overloaded per arm because the arms really do have disjoint refusals — a URL
 * never refuses as a paste — and a caller whose own error type attaches data to
 * one of them (the web form's `invalid_url` carries the URL) must not have to
 * handle a reason this call cannot return.
 */
export function linkOrTextMaterialSpec(input: {
  kind: "url";
  url: string;
}): LinkOrTextMaterialResult<LinkMaterialRefusal>;
export function linkOrTextMaterialSpec(input: {
  kind: "pasted_text";
  content: string;
}): LinkOrTextMaterialResult<TextMaterialRefusal>;
export function linkOrTextMaterialSpec(
  input: LinkOrTextMaterialInput,
): LinkOrTextMaterialResult<LinkOrTextMaterialRefusal>;
export function linkOrTextMaterialSpec(
  input: LinkOrTextMaterialInput,
): LinkOrTextMaterialResult<LinkOrTextMaterialRefusal> {
  if (input.kind === "url") {
    try {
      // The same guard the worker re-applies at fetch time: a URL that cannot
      // pass never becomes a row.
      assertFetchableUrl(input.url);
    } catch {
      return { ok: false, reason: "invalid_url" };
    }
    return { ok: true, spec: { kind: "url", ref: input.url, label: input.url } };
  }
  // Transports CRLF-normalize textarea values; store the canonical form so the
  // row never carries a transport artifact.
  const content = input.content.replace(/\r\n/g, "\n").trim();
  if (content === "") return { ok: false, reason: "blank_paste" };
  if (content.length > IMPORT_PASTE_MAX_CHARS) return { ok: false, reason: "paste_too_long" };
  return {
    ok: true,
    spec: { kind: "pasted_text", ref: "", label: pastedTextLabel(content), content },
  };
}

const resolutionRecordSchema = z.record(z.string(), importDraftResolutionSchema);

/** Stored-object-key ceiling (ADR-0153): thumbnail keys are one-line values. */
const thumbnailRefSchema = z.string().min(1).max(STRING_SHORT_MAX_LENGTH);

/**
 * Register a batch of sources for one person: rows without a completed draft
 * start `queued` and get their `profile_import:process_source` job in THIS
 * transaction; URL rows may also carry an immediate review seed. Rows with a
 * completed synchronous draft start `drafted`, and rows carrying a
 * registration-time `error` start `failed` — persisted beside their siblings
 * so one bad source never costs the batch, with no job, no review seed, and
 * no thumbnail lane. Returns registration order.
 *
 * With `thumbnails: true` (the caller's storage-configured gate — this
 * package never imports `@matchwire/storage`), rows of a thumbnail-eligible
 * kind (`importSourceThumbnailKind`: URLs, `.pdf` documents) additionally
 * start `thumbnail_status='queued'` and get a second, independent
 * `profile_import:render_thumbnail` job in the SAME transaction. Ineligible
 * kinds keep `thumbnail_status` NULL and enqueue nothing extra.
 */
export async function createImportSources(
  db: AnyDb,
  input: { personId: string; sources: readonly NewImportSourceSpec[]; thumbnails?: boolean },
): Promise<ProfileImportSource[]> {
  if (input.sources.length === 0) return [];
  const specs = input.sources.map(parseSourceSpec);
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id, resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1)
      .for("update");
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist`);
    }
    const rows: ProfileImportSource[] = [];
    const existingLinks = new Set(
      [
        person.resume.basics.url,
        ...(person.resume.basics.profiles ?? []).map((profile) => profile.url),
      ].flatMap((url) => (url === undefined ? [] : [normalizeLinkUrl(url)])),
    );
    // Registration order must survive the batch: rows inserted in one
    // transaction share now(), so created_at gets a per-spec millisecond
    // offset — `listImportSources`' (created_at, id) order stays stable.
    const base = Date.now();
    for (const [index, spec] of specs.entries()) {
      // A born-failed row records the verdict and nothing else: no review
      // seed, no thumbnail lane, and (below) no job — its siblings register
      // exactly as they would alone.
      const registrationDraft: ImportSourceDraft | null =
        spec.error !== null
          ? null
          : (spec.draft ??
            (spec.kind === "url" && !existingLinks.has(normalizeLinkUrl(spec.ref))
              ? {
                  fragment: importFragmentWriteSchema.parse({ basics: { url: spec.ref } }),
                  resolved: {},
                }
              : null));
      const withThumbnail =
        spec.error === null &&
        input.thumbnails === true &&
        importSourceThumbnailKind(spec.kind, spec.ref) !== null;
      const [row] = await tx
        .insert(profileImportSources)
        .values({
          personId: input.personId,
          kind: spec.kind,
          ref: spec.ref,
          content: spec.content,
          label: spec.label,
          status: spec.error !== null ? "failed" : spec.draft === null ? "queued" : "drafted",
          error: spec.error ?? undefined,
          draft: registrationDraft ?? undefined,
          thumbnailStatus: withThumbnail ? "queued" : undefined,
          createdAt: new Date(base + index),
        })
        .returning();
      if (row === undefined) throw new Error("import source insert returned no row");
      rows.push(row);
      if (row.status === "queued") {
        await enqueueJobInTx(
          tx,
          PROCESS_IMPORT_SOURCE_TASK,
          { sourceId: row.id },
          { maxAttempts: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS },
        );
      }
      if (withThumbnail) {
        await enqueueJobInTx(
          tx,
          RENDER_IMPORT_THUMBNAIL_TASK,
          { sourceId: row.id },
          { maxAttempts: RENDER_IMPORT_THUMBNAIL_MAX_ATTEMPTS },
        );
      }
    }
    return rows;
  });
}

/** The person's tray, registration order (oldest first). */
export async function listImportSources(
  db: AnyDb,
  personId: string,
): Promise<ProfileImportSource[]> {
  return await withTransaction(db, async (tx) => {
    return await tx
      .select()
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, personId))
      .orderBy(asc(profileImportSources.createdAt), asc(profileImportSources.id));
  });
}

/** Worker read: the row by id, or null (row deleted → no-op). */
export async function getImportSourceForProcessing(
  db: AnyDb,
  sourceId: string,
): Promise<ProfileImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(profileImportSources)
      .where(eq(profileImportSources.id, sourceId))
      .limit(1);
    return row ?? null;
  });
}

/**
 * Worker transition: claim the row for processing. Only `queued` or
 * `processing` (a retry re-entering) rows move; anything else returns null
 * and the worker stands down (a deleted/re-reviewed row never regresses).
 * The claim opens the first stage (`reading` — fetch/read-back), so a
 * retry's re-claim also resets a stale `extracting` honestly.
 */
export async function markImportSourceProcessing(
  db: AnyDb,
  sourceId: string,
): Promise<ProfileImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(profileImportSources)
      .set({ status: "processing", stage: "reading", updatedAt: new Date() })
      .where(
        and(
          eq(profileImportSources.id, sourceId),
          inArray(profileImportSources.status, ["queued", "processing"]),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/**
 * Worker stage advance while `processing` — the honest phase boundary write
 * (the LLM structuring call is about to start). Settled rows never move.
 */
export async function markImportSourceStage(
  db: AnyDb,
  sourceId: string,
  stage: ImportSourceStage,
): Promise<ProfileImportSource | null> {
  const parsed = importSourceStageSchema.parse(stage);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(profileImportSources)
      .set({ stage: parsed, updatedAt: new Date() })
      .where(
        and(eq(profileImportSources.id, sourceId), eq(profileImportSources.status, "processing")),
      )
      .returning();
    return row ?? null;
  });
}

/** Worker transition: atomically merge the grown draft into the latest human-reviewed row. */
export async function markImportSourceDrafted(
  db: AnyDb,
  sourceId: string,
  draft: ImportSourceDraft,
): Promise<ProfileImportSource | null> {
  const parsed = importSourceDraftSchema.parse(draft);
  return await withTransaction(db, async (tx) => {
    const [current] = await tx
      .select()
      .from(profileImportSources)
      .where(
        and(
          eq(profileImportSources.id, sourceId),
          inArray(profileImportSources.status, ["queued", "processing"]),
        ),
      )
      .limit(1)
      .for("update");
    if (current === undefined) return null;
    const currentDraft = current.draft;
    const currentBasics = currentDraft?.fragment.basics;
    const merged: ImportSourceDraft = {
      fragment: {
        ...parsed.fragment,
        ...(parsed.fragment.basics === undefined && currentBasics === undefined
          ? {}
          : { basics: { ...parsed.fragment.basics, ...currentBasics } }),
      },
      // Review resolution belongs to the human. Read it only after locking so
      // a racing apply/dismiss is never overwritten by an older worker value.
      resolved: currentDraft?.resolved ?? parsed.resolved,
    };
    const [row] = await tx
      .update(profileImportSources)
      .set({ status: "drafted", stage: null, draft: merged, error: null, updatedAt: new Date() })
      .where(eq(profileImportSources.id, sourceId))
      .returning();
    return row ?? null;
  });
}

/** Worker transition: this source failed for good — code from the closed vocabulary, stage cleared. */
export async function markImportSourceFailed(
  db: AnyDb,
  sourceId: string,
  error: ImportSourceErrorCode,
): Promise<ProfileImportSource | null> {
  const code = importSourceErrorCodeSchema.parse(error);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(profileImportSources)
      .set({ status: "failed", stage: null, error: code, updatedAt: new Date() })
      .where(
        and(
          eq(profileImportSources.id, sourceId),
          inArray(profileImportSources.status, ["queued", "processing"]),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/**
 * Thumbnail-lane claim: only `queued`/`processing` lanes move (a retry
 * re-entering claims again); a settled (`ready`/`failed`), lane-less (NULL),
 * or deleted row returns null and the renderer stands down — a stale retry
 * never regresses a finished thumbnail.
 */
export async function markImportSourceThumbnailProcessing(
  db: AnyDb,
  sourceId: string,
): Promise<ProfileImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(profileImportSources)
      .set({ thumbnailStatus: "processing", updatedAt: new Date() })
      .where(
        and(
          eq(profileImportSources.id, sourceId),
          inArray(profileImportSources.thumbnailStatus, ["queued", "processing"]),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/**
 * Thumbnail-lane success: store the rendered object's key. Settled lanes
 * never move — a null return tells the renderer its upload lost the race
 * (row deleted mid-render) and the object must be deleted again.
 */
export async function markImportSourceThumbnailReady(
  db: AnyDb,
  sourceId: string,
  thumbnailRef: string,
): Promise<ProfileImportSource | null> {
  const ref = thumbnailRefSchema.parse(thumbnailRef);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(profileImportSources)
      .set({ thumbnailStatus: "ready", thumbnailRef: ref, updatedAt: new Date() })
      .where(
        and(
          eq(profileImportSources.id, sourceId),
          inArray(profileImportSources.thumbnailStatus, ["queued", "processing"]),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/** Thumbnail-lane failure: the shelf falls back to the file-kind icon. No error code — detail stays in logs. */
export async function markImportSourceThumbnailFailed(
  db: AnyDb,
  sourceId: string,
): Promise<ProfileImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(profileImportSources)
      .set({ thumbnailStatus: "failed", updatedAt: new Date() })
      .where(
        and(
          eq(profileImportSources.id, sourceId),
          inArray(profileImportSources.thumbnailStatus, ["queued", "processing"]),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/**
 * Record review consumption: merge `entries` into `draft.resolved` (later
 * reviews of the same key overwrite — the last human word wins). Refuses on
 * a row that is not this person's or has no draft.
 */
export async function resolveImportDraftEntries(
  db: AnyDb,
  input: {
    personId: string;
    sourceId: string;
    entries: Record<string, ImportDraftResolution>;
  },
): Promise<ProfileImportSource> {
  const entries = resolutionRecordSchema.parse(input.entries);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(profileImportSources)
      .where(
        and(
          eq(profileImportSources.personId, input.personId),
          eq(profileImportSources.id, input.sourceId),
        ),
      )
      .limit(1)
      .for("update");
    if (row === undefined) refuse("source_not_found");
    if (row.draft === null) refuse("no_draft");
    const draft: ImportSourceDraft = {
      fragment: row.draft.fragment,
      resolved: { ...row.draft.resolved, ...entries },
    };
    const [updated] = await tx
      .update(profileImportSources)
      .set({ draft, updatedAt: new Date() })
      .where(eq(profileImportSources.id, row.id))
      .returning();
    if (updated === undefined) throw new Error("draft resolution update lost its row");
    return updated;
  });
}

/**
 * Re-run one FAILED tray row without re-selecting the file: back to `queued`
 * with `error` cleared and any registration-time draft preserved, and the processing job enqueued
 * in the SAME transaction (the `createImportSources` posture — ids only). The
 * predicate is person-scoped AND status-gated, so another person's row, a
 * missing row, or any non-failed row is a no-op returning null — a retry can
 * never regress an in-flight or drafted sibling.
 */
export async function retryImportSource(
  db: AnyDb,
  input: { personId: string; sourceId: string },
): Promise<ProfileImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(profileImportSources)
      .set({ status: "queued", error: null, updatedAt: new Date() })
      .where(
        and(
          eq(profileImportSources.personId, input.personId),
          eq(profileImportSources.id, input.sourceId),
          eq(profileImportSources.status, "failed"),
        ),
      )
      .returning();
    if (row === undefined) return null;
    await enqueueJobInTx(
      tx,
      PROCESS_IMPORT_SOURCE_TASK,
      { sourceId: row.id },
      { maxAttempts: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS },
    );
    return row;
  });
}

/** Remove one tray row through the row-delete control. Idempotent: a missing row returns null. */
export async function deleteImportSource(
  db: AnyDb,
  input: { personId: string; sourceId: string },
): Promise<ProfileImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .delete(profileImportSources)
      .where(
        and(
          eq(profileImportSources.personId, input.personId),
          eq(profileImportSources.id, input.sourceId),
        ),
      )
      .returning();
    return row ?? null;
  });
}
