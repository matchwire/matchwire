import {
  type DisclosureContext,
  EMPTY_ORG_BRIEF_DEFAULTS,
  lintOrgBriefDefaultsDoc,
  type OrgBriefDefaultsDoc,
  type OrgBriefDefaultsLintViolation,
  orgBriefDefaultsDocSchema,
} from "@matchwire/schema";
import { and, eq, lt, sql } from "drizzle-orm";
import { jobRefVisibilitySql } from "./job-visibility";
import { jobBriefs, organizationBriefDefaults, organizationBriefDefaultVersions } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Org-brief-defaults choke points are the one read/write path for the
 * organization-wide judgment defaults (`organization_brief_defaults` +
 * `organization_brief_default_versions`) — one versioned row document per
 * organization, inherited by every job brief at its CONFIRMED version. Two writer surfaces
 * share it, both through here: the
 * `/company/tell` editor (one row-sized edit applied to the document read
 * under the write lock, `company-tell.server.ts`) and the employer MCP's
 * `get_org_brief_defaults` / `save_org_brief_defaults` (whole-document,
 * passing the version it read as `expectedVersion`, product canon
 * §5 — UI and MCP have the same scope).
 *
 * Conventions enforced here:
 * - Every write `orgBriefDefaultsDocSchema.parse`s the document it stores
 *   (ADR-0065) and runs the ADR-0146 legal lint right after the parse: a
 *   document matching the lexicon throws
 *   {@link OrgBriefDefaultsProhibitedError} with the typed violations and
 *   writes nothing — the `saveJobBrief` position, same lexicon. The
 *   whole-document save refuses BEFORE the transaction; the in-place edit
 *   refuses inside it and rolls back.
 * - Every write holds the organization's row lock from its read to its
 *   write, a first save included, so no write is built on a document
 *   another write has already replaced.
 * - Real change only mints a version: an identical re-save returns the
 *   current version and writes nothing (the `saveJobBrief` regime), so a
 *   version always means the effective inputs of some job COULD change.
 * - **Zero fan-out by construction**: saving here writes the two org tables
 *   and NOTHING else — no `job_briefs` row, no `job_brief_versions` row, no
 *   criteria, no fit report moves. A job's effective brief follows its own
 *   pin (`job_briefs.org_defaults_version`); the only path that moves it is
 *   the per-job adopt verb in `job-briefs.ts`.
 * - Reads are organization-scoped by predicate; there is no cross-org
 *   surface and no existence oracle to protect (the row is the caller's own
 *   organization's).
 */

/**
 * Prohibited-criteria refusal (ADR-0146 extended to the org document): the
 * parsed document matched the conservative lexicon, so the save stops —
 * zero writes, no version, no snapshot. Carries the typed
 * violations (row id + row category + matched expression) for the editor's
 * stable refusal template; the `JobBriefProhibitedError` stance.
 */
export class OrgBriefDefaultsProhibitedError extends Error {
  override name = "OrgBriefDefaultsProhibitedError";
  constructor(readonly violations: readonly OrgBriefDefaultsLintViolation[]) {
    super(
      `the org defaults contain prohibited criteria: ${violations
        .map((violation) => `${violation.category} “${violation.expression}”`)
        .join(", ")}`,
    );
  }
}

export type OrgBriefDefaultsRefusalReason = "defaults_moved";

/**
 * Typed refusal of an org-defaults save — zero writes (the
 * `JobBriefRefusedError` shape). `defaults_moved`: the caller passed an
 * `expectedVersion` and the row's version under the write lock is a
 * different one, so another save landed between the caller's read and this
 * write — re-read the document and re-apply the edit on top of it.
 */
export class OrgBriefDefaultsRefusedError extends Error {
  override name = "OrgBriefDefaultsRefusedError";
  constructor(
    readonly reason: OrgBriefDefaultsRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const DEFAULTS_MOVED_MESSAGE =
  "the organization's brief defaults changed since they were read; re-read and retry";

/**
 * Read the organization's current defaults. `null` when the organization has
 * never saved any — version 0, the empty document (callers compose with
 * {@link EMPTY_ORG_BRIEF_DEFAULTS}). The stored document is re-`parse`d on
 * the way out, so callers always hold a valid {@link OrgBriefDefaultsDoc}.
 */
export async function getOrgBriefDefaults(
  db: AnyDb | Transaction,
  context: DisclosureContext,
): Promise<{ doc: OrgBriefDefaultsDoc; version: number } | null> {
  const [row] = await db
    .select({ doc: organizationBriefDefaults.doc, version: organizationBriefDefaults.version })
    .from(organizationBriefDefaults)
    .where(eq(organizationBriefDefaults.organizationId, context.organizationId))
    .limit(1);
  if (row === undefined) return null;
  return { doc: orgBriefDefaultsDocSchema.parse(row.doc), version: row.version };
}

/**
 * Resolve the document AS OF one version — what pinned composition and the
 * recheck diff read. Version 0 is the empty document (no snapshot row
 * exists for it by construction). A missing snapshot for a version > 0 is
 * an integrity break, not a refusal: snapshots are append-only and every
 * pin was minted from an existing version, so this throws plainly.
 */
export async function getOrgBriefDefaultsAtVersion(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  version: number,
): Promise<OrgBriefDefaultsDoc> {
  if (version === 0) return EMPTY_ORG_BRIEF_DEFAULTS;
  const [row] = await db
    .select({ doc: organizationBriefDefaultVersions.doc })
    .from(organizationBriefDefaultVersions)
    .where(
      and(
        eq(organizationBriefDefaultVersions.organizationId, context.organizationId),
        eq(organizationBriefDefaultVersions.version, version),
      ),
    )
    .limit(1);
  if (row === undefined) {
    throw new Error(`org brief defaults v${version} has no snapshot in this organization`);
  }
  return orgBriefDefaultsDocSchema.parse(row.doc);
}

async function readCurrentForUpdate(
  tx: Transaction,
  organizationId: string,
): Promise<{ doc: unknown; version: number } | undefined> {
  const [row] = await tx
    .select({ doc: organizationBriefDefaults.doc, version: organizationBriefDefaults.version })
    .from(organizationBriefDefaults)
    .where(eq(organizationBriefDefaults.organizationId, organizationId))
    .limit(1)
    .for("update");
  return row;
}

/**
 * The one writer of the two org tables. Takes the organization's row lock,
 * reads the document under it, asks `next` for the document to store given
 * that read, and writes: an unchanged document mints nothing, a real change
 * bumps the version and appends its snapshot. `next` throws to refuse — the
 * transaction rolls back with zero writes.
 *
 * An organization that never saved has no row to lock, so its first save is
 * an `INSERT … ON CONFLICT DO NOTHING` (the `saveCompanyProfile` stance): a
 * concurrent first save that committed in between leaves ours a no-op, the
 * winner's row is then read `FOR UPDATE`, and `next` runs again on the
 * winner's document — a caller that stated a version is refused there.
 */
async function writeUnderLock(
  db: AnyDb | Transaction,
  organizationId: string,
  expectedVersion: number | undefined,
  next: (current: OrgBriefDefaultsDoc) => OrgBriefDefaultsDoc,
): Promise<{ version: number }> {
  return await withTransaction(db, async (tx) => {
    let current = await readCurrentForUpdate(tx, organizationId);
    if (expectedVersion !== undefined && (current?.version ?? 0) !== expectedVersion) {
      throw new OrgBriefDefaultsRefusedError("defaults_moved", DEFAULTS_MOVED_MESSAGE);
    }
    if (current === undefined) {
      const doc = next(EMPTY_ORG_BRIEF_DEFAULTS);
      const inserted = await tx
        .insert(organizationBriefDefaults)
        .values({ organizationId, doc, version: 1 })
        .onConflictDoNothing({ target: organizationBriefDefaults.organizationId })
        .returning({ version: organizationBriefDefaults.version });
      if (inserted.length > 0) {
        await tx
          .insert(organizationBriefDefaultVersions)
          .values({ organizationId, version: 1, doc });
        return { version: 1 };
      }
      // No row at all here would mean the winner vanished again, which
      // nothing can do today — an integrity break, never a silent answer.
      current = await readCurrentForUpdate(tx, organizationId);
      if (current === undefined) {
        throw new Error("org brief defaults row vanished between a refused INSERT and its re-read");
      }
      if (expectedVersion !== undefined) {
        throw new OrgBriefDefaultsRefusedError("defaults_moved", DEFAULTS_MOVED_MESSAGE);
      }
    }
    // A stored document that no longer parses is an integrity break; it must
    // not reach the caller looking like a refusal of the caller's own input.
    const parsed = orgBriefDefaultsDocSchema.safeParse(current.doc);
    if (!parsed.success) {
      throw new Error("the stored org brief defaults do not parse", { cause: parsed.error });
    }
    const stored = parsed.data;
    const doc = next(stored);
    if (JSON.stringify(stored) === JSON.stringify(doc)) {
      return { version: current.version };
    }
    const version = current.version + 1;
    await tx
      .update(organizationBriefDefaults)
      .set({ doc, version })
      .where(eq(organizationBriefDefaults.organizationId, organizationId));
    await tx.insert(organizationBriefDefaultVersions).values({ organizationId, version, doc });
    return { version };
  });
}

function parsedAndLinted(input: OrgBriefDefaultsDoc): OrgBriefDefaultsDoc {
  const doc = orgBriefDefaultsDocSchema.parse(input);
  const violations = lintOrgBriefDefaultsDoc(doc);
  if (violations.length > 0) {
    throw new OrgBriefDefaultsProhibitedError(violations);
  }
  return doc;
}

/** What a save hands the choke: the whole document, or an edit of the stored one. */
export type OrgBriefDefaultsSaveInput = { expectedVersion?: number } & (
  | { doc: OrgBriefDefaultsDoc; edit?: never }
  | { edit: (current: OrgBriefDefaultsDoc) => OrgBriefDefaultsDoc; doc?: never }
);

/**
 * Save the organization's defaults (`UNIQUE(organization_id)` keeps it one
 * row per organization). Inside one transaction the organization's row is
 * locked (serializes concurrent writers, a first save included), an
 * unchanged document returns the current version WITHOUT minting one, and a
 * real change bumps `version` and appends the
 * `organization_brief_default_versions` snapshot in the same transaction.
 * Writes NOTHING outside the two org tables — no job's brief, version row,
 * criteria, or report moves here (zero fan-out; adoption is per-job).
 *
 * Two forms of input:
 * - `doc` — the whole document. Parsed and linted BEFORE the transaction
 *   (violation = zero DB contact). A caller that read the document and
 *   edits it whole passes the version it read as `expectedVersion`; a
 *   different version under the lock refuses typed
 *   ({@link OrgBriefDefaultsRefusedError} `defaults_moved`) with zero
 *   writes, so no concurrent writer's rows are silently dropped. Without
 *   `expectedVersion` the document replaces whatever is stored — the form
 *   test seeding uses, wrong for a document derived from a read.
 * - `edit` — a function from the document read UNDER the lock to the
 *   document to store, so a save that committed a moment earlier is part of
 *   what the edit builds on and is never written over. The result is parsed
 *   and linted inside the transaction (the edited document does not exist
 *   before the locked read); a Zod or ADR-0146 refusal, or anything `edit`
 *   throws, rolls back with zero writes. `edit` may run twice (a first save
 *   that lost the insert), so it returns the same edit for the same input.
 *   `expectedVersion`, when stated, is compared under the lock BEFORE `edit`
 *   runs — for an edit that replaces or removes something the caller read.
 *   Omitted, the edit applies to whatever is current — right only for an
 *   edit that takes nothing away.
 */
export async function saveOrgBriefDefaults(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: OrgBriefDefaultsSaveInput,
): Promise<{ version: number }> {
  const { edit } = input;
  if (edit !== undefined) {
    return await writeUnderLock(db, context.organizationId, input.expectedVersion, (current) =>
      parsedAndLinted(edit(current)),
    );
  }
  const doc = parsedAndLinted(input.doc);
  return await writeUnderLock(db, context.organizationId, input.expectedVersion, () => doc);
}

/**
 * How many of this organization's job briefs are pinned BEHIND the current
 * defaults version — the editor's save-result forecast of how many jobs
 * now need review. A count and nothing else at the type level: the org
 * side never lists the jobs (the entrances live in each job's room and
 * workspace). 0 when the organization has no defaults.
 */
export async function countJobBriefsBehindOrgDefaults(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: { personId: string | null },
): Promise<number> {
  const current = await getOrgBriefDefaults(db, context);
  if (current === null) return 0;
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(jobBriefs)
    .where(
      and(
        eq(jobBriefs.organizationId, context.organizationId),
        lt(jobBriefs.orgDefaultsVersion, current.version),
        // ADR-0149: an assignee-only job's brief never inflates the saver's
        // forecast — a count the viewer cannot reconcile with any list would
        // itself be the leak (decision ②).
        jobRefVisibilitySql(viewer, {
          organizationId: sql`${context.organizationId}`,
          jobId: sql`${jobBriefs.jobId}`,
        }),
      ),
    );
  return row?.count ?? 0;
}
