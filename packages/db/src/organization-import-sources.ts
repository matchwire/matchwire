import {
  type DisclosureContext,
  type EmployerImportDraft,
  employerImportDraftSchema,
  type ImportDraftResolution,
  importDraftResolutionSchema,
  type ImportSourceErrorCode,
  importSourceErrorCodeSchema,
  importPastedContentSchema,
  type ImportSourceStage,
  importSourceStageSchema,
  type OrgImportSourceKind,
  orgImportSourceKindSchema,
  PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
  PROCESS_ORG_IMPORT_SOURCE_TASK,
} from "@matchwire/schema";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { enqueueJobInTx } from "./queue";
import { jobs, type OrganizationImportSource, organizationImportSources } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * The employer import-tray seam is the only writer of
 * `organization_import_sources` (registered in `CHOKE_WRITE_PROTECTION`,
 * ADR-0101), mirroring the candidate tray onto org-owned rows.
 *
 * Two caller classes, two scopes:
 * - **Staff-facing verbs** (`createOrgImportSources`, `listOrgImportSources`,
 *   `resolveOrgImportDraftEntries`, `deleteOrgImportSource`) run from the
 *   staff realm session and scope every predicate to the organization AND the
 *   face (`jobId` — null = company face, non-null = that job's face), so a
 *   company-face verb can never touch a job-face row.
 * - **Worker verbs** (`getOrgImportSourceForProcessing`, the `mark*`
 *   transitions) run from the queue payload, which is IDs ONLY — they scope
 *   by organization + row id, and can never widen what the staff verbs wrote.
 *
 * Registration enqueues `org_import:process_source` for every row IN the
 * same transaction so every employer row starts `queued`
 * (no synchronous path exists on this face: no LAPRAS, no JSON Resume).
 * One row's failure never touches its siblings. Every verb runs inside
 * `withTransaction` and carries an explicit organization predicate. The worker's only
 * write target is this table:
 * `organization_profiles` / `jobs` have no write path from here, making
 * automatic confirmation structurally impossible.
 */

const REFUSAL_MESSAGES = {
  source_not_found: "import source not found on this face",
  no_draft: "import source has no draft to resolve against",
} as const;

export type OrgImportSourceRefusalReason = keyof typeof REFUSAL_MESSAGES;

export class OrgImportSourceRefusedError extends Error {
  override name = "OrgImportSourceRefusedError";
  readonly reason: OrgImportSourceRefusalReason;
  constructor(reason: OrgImportSourceRefusalReason) {
    super(REFUSAL_MESSAGES[reason]);
    this.reason = reason;
  }
}

function refuse(reason: OrgImportSourceRefusalReason): never {
  throw new OrgImportSourceRefusedError(reason);
}

/** One source to register: a URL, a stored document, or pasted text. */
export interface NewOrgImportSourceSpec {
  kind: OrgImportSourceKind;
  /** Stored-object key (`imports/org/<organization>/…`) or URL. Never contents; `""` on `pasted_text`. */
  ref: string;
  label: string;
  /** Pasted body — `pasted_text` only (trimmed non-blank, bounded); absent on referenced kinds. */
  content?: string | null;
}

function isConnectorPick(kind: "url" | "file_document" | "google_drive_file" | "notion_page") {
  return kind === "google_drive_file" || kind === "notion_page";
}

/** Validate one spec: paste rows carry content and no ref; referenced kinds the reverse. */
function parseSourceSpec(source: NewOrgImportSourceSpec) {
  const kind = orgImportSourceKindSchema.parse(source.kind);
  if (kind === "pasted_text") {
    if (source.ref !== "") {
      throw new RangeError("pasted_text rows carry content, never a ref");
    }
    return {
      kind,
      ref: "",
      label: source.label,
      content: importPastedContentSchema.parse(source.content),
    };
  }
  if (source.content != null) {
    throw new RangeError(`${kind} rows carry a ref, never content`);
  }
  // Connector picks reference the provider's file/page id — an empty ref has
  // nothing to fetch (the symmetric arm of "ref is a reference, never contents").
  if (isConnectorPick(kind) && source.ref === "") {
    throw new RangeError(`${kind} rows carry the provider's file/page id as ref`);
  }
  return { kind, ref: source.ref, label: source.label, content: null };
}

const resolutionRecordSchema = z.record(z.string(), importDraftResolutionSchema);

/** The face predicate: company face = `job_id IS NULL`, job face = `job_id = $1`. */
function facePredicate(jobId: string | null) {
  return jobId === null
    ? isNull(organizationImportSources.jobId)
    : eq(organizationImportSources.jobId, jobId);
}

/**
 * Register a batch of sources for one face: every row starts `queued` and
 * gets its `org_import:process_source` job in THIS transaction. A non-null
 * `jobId` must name a job of this organization (cross-organization ids are
 * indistinguishable from missing ones). Returns the created rows in
 * registration order.
 */
export async function createOrgImportSources(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string | null; sources: readonly NewOrgImportSourceSpec[] },
): Promise<OrganizationImportSource[]> {
  if (input.sources.length === 0) return [];
  // All-or-nothing: one invalid spec (bad kind, blank/oversized paste) rejects
  // the whole batch before any write.
  const specs = input.sources.map(parseSourceSpec);
  return await withTransaction(db, async (tx) => {
    if (input.jobId !== null) {
      const [job] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.id, input.jobId), eq(jobs.organizationId, context.organizationId)))
        .limit(1);
      if (job === undefined) {
        throw new RangeError(`job ${input.jobId} does not exist in this organization`);
      }
    }
    const rows: OrganizationImportSource[] = [];
    // Registration order must survive the batch: rows inserted in one
    // transaction share now(), so created_at gets a per-spec millisecond
    // offset — `listOrgImportSources`' (created_at, id) order stays stable.
    const base = Date.now();
    for (const [index, spec] of specs.entries()) {
      const [row] = await tx
        .insert(organizationImportSources)
        .values({
          organizationId: context.organizationId,
          jobId: input.jobId,
          kind: spec.kind,
          ref: spec.ref,
          label: spec.label,
          content: spec.content,
          status: "queued",
          createdAt: new Date(base + index),
        })
        .returning();
      if (row === undefined) throw new Error("import source insert returned no row");
      rows.push(row);
      await enqueueJobInTx(
        tx,
        PROCESS_ORG_IMPORT_SOURCE_TASK,
        { organizationId: context.organizationId, sourceId: row.id },
        { maxAttempts: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS },
      );
    }
    return rows;
  });
}

/** One face's tray, registration order (oldest first). */
export async function listOrgImportSources(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string | null },
): Promise<OrganizationImportSource[]> {
  return await withTransaction(db, async (tx) => {
    return await tx
      .select()
      .from(organizationImportSources)
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          facePredicate(input.jobId),
        ),
      )
      .orderBy(asc(organizationImportSources.createdAt), asc(organizationImportSources.id));
  });
}

/** Worker read: the row by id within the payload's organization, or null (row deleted → no-op). */
export async function getOrgImportSourceForProcessing(
  db: AnyDb,
  context: DisclosureContext,
  sourceId: string,
): Promise<OrganizationImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(organizationImportSources)
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          eq(organizationImportSources.id, sourceId),
        ),
      )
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
export async function markOrgImportSourceProcessing(
  db: AnyDb,
  context: DisclosureContext,
  sourceId: string,
): Promise<OrganizationImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(organizationImportSources)
      .set({ status: "processing", stage: "reading", updatedAt: new Date() })
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          eq(organizationImportSources.id, sourceId),
          inArray(organizationImportSources.status, ["queued", "processing"]),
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
export async function markOrgImportSourceStage(
  db: AnyDb,
  context: DisclosureContext,
  sourceId: string,
  stage: ImportSourceStage,
): Promise<OrganizationImportSource | null> {
  const parsed = importSourceStageSchema.parse(stage);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(organizationImportSources)
      .set({ stage: parsed, updatedAt: new Date() })
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          eq(organizationImportSources.id, sourceId),
          eq(organizationImportSources.status, "processing"),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/** Worker transition: the draft grew — store it, clear any error and the stage. */
export async function markOrgImportSourceDrafted(
  db: AnyDb,
  context: DisclosureContext,
  sourceId: string,
  draft: EmployerImportDraft,
): Promise<OrganizationImportSource | null> {
  const parsed = employerImportDraftSchema.parse(draft);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(organizationImportSources)
      .set({ status: "drafted", stage: null, draft: parsed, error: null, updatedAt: new Date() })
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          eq(organizationImportSources.id, sourceId),
          inArray(organizationImportSources.status, ["queued", "processing"]),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/** Worker transition: this source failed for good — code from the closed vocabulary, stage cleared. */
export async function markOrgImportSourceFailed(
  db: AnyDb,
  context: DisclosureContext,
  sourceId: string,
  error: ImportSourceErrorCode,
): Promise<OrganizationImportSource | null> {
  const code = importSourceErrorCodeSchema.parse(error);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(organizationImportSources)
      .set({ status: "failed", stage: null, error: code, updatedAt: new Date() })
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          eq(organizationImportSources.id, sourceId),
          inArray(organizationImportSources.status, ["queued", "processing"]),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/**
 * Record review consumption: merge `entries` into `draft.resolved` (later
 * reviews of the same key overwrite — the last human word wins). Refuses on
 * a row outside this face or without a draft.
 */
export async function resolveOrgImportDraftEntries(
  db: AnyDb,
  context: DisclosureContext,
  input: {
    jobId: string | null;
    sourceId: string;
    entries: Record<string, ImportDraftResolution>;
  },
): Promise<OrganizationImportSource> {
  const entries = resolutionRecordSchema.parse(input.entries);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(organizationImportSources)
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          facePredicate(input.jobId),
          eq(organizationImportSources.id, input.sourceId),
        ),
      )
      .limit(1)
      .for("update");
    if (row === undefined) refuse("source_not_found");
    if (row.draft === null) refuse("no_draft");
    const draft: EmployerImportDraft = {
      fragment: row.draft.fragment,
      resolved: { ...row.draft.resolved, ...entries },
    };
    const [updated] = await tx
      .update(organizationImportSources)
      .set({ draft, updatedAt: new Date() })
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          eq(organizationImportSources.id, row.id),
        ),
      )
      .returning();
    if (updated === undefined) throw new Error("draft resolution update lost its row");
    return updated;
  });
}

/** Remove one tray row through the row-delete control. Idempotent: a missing row returns null. */
export async function deleteOrgImportSource(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string | null; sourceId: string },
): Promise<OrganizationImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .delete(organizationImportSources)
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          facePredicate(input.jobId),
          eq(organizationImportSources.id, input.sourceId),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/**
 * Re-queue one FAILED row through the row-retry control: status back to
 * `queued`, the error code and stage cleared, and a fresh ids-only
 * `org_import:process_source` job in THIS transaction (the registration
 * enqueue's exact payload). Scoped to the organization AND the face — a
 * company-face retry can never re-run a job-face row. Non-failed rows and
 * rows outside the face return null and write nothing (the stored `ref` is
 * re-read by the worker — no re-upload, no re-registration). `draft` is
 * untouched, like the candidate verb.
 */
export async function retryOrgImportSource(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string | null; sourceId: string },
): Promise<OrganizationImportSource | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .update(organizationImportSources)
      .set({ status: "queued", error: null, stage: null, updatedAt: new Date() })
      .where(
        and(
          eq(organizationImportSources.organizationId, context.organizationId),
          facePredicate(input.jobId),
          eq(organizationImportSources.id, input.sourceId),
          eq(organizationImportSources.status, "failed"),
        ),
      )
      .returning();
    if (row === undefined) return null;
    await enqueueJobInTx(
      tx,
      PROCESS_ORG_IMPORT_SOURCE_TASK,
      { organizationId: context.organizationId, sourceId: row.id },
      { maxAttempts: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS },
    );
    return row;
  });
}
