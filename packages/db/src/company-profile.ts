import {
  type CompanyProfile,
  companyProfileSchema,
  type DisclosureContext,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { organizationProfiles } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Company-profile choke points are the one read/write path for
 * `organization_profiles` — the canonical company profile (intro / facts /
 * links), one row per organization. The company editing surface, import
 * tray, and MCP tools all call these; nothing else touches the table
 * (CHOKE_WRITE_PROTECTION, ADR-0101).
 *
 * Conventions enforced here:
 * - Every write `companyProfileSchema.parse`s its input BEFORE touching the
 *   DB (ADR-0065; reject = no write, the ZodError propagates). The caller
 *   supplies `schemaVersion` with `COMPANY_PROFILE_VERSION` — the
 *   `saveCandidateProfile` stance.
 * - Every access runs inside ONE `withTransaction` transaction with an
 *   explicit organization predicate.
 * - The document carries an integer `version` (1 on the first save, +1 on
 *   every later one). A caller that read the document and edits it over a
 *   long window passes that version as `expectedVersion`; a different
 *   current version under the row lock refuses typed with zero writes
 *   ({@link CompanyProfileRefusedError} `profile_moved`), so no concurrent
 *   editor's save is silently overwritten. Omitted, the save is the
 *   latest-wins upsert it always was — `saveOrgBriefDefaults`' whole-document
 *   form.
 * - No reindex pairing: the company profile is not a chunks projection
 *   target; the posting-page exposure joins it at read time.
 * - The organization's legal title is not here: reading and renaming it
 *   stays `org.ts`'s job.
 */

export type CompanyProfileRefusalReason = "profile_moved";

/**
 * Typed refusal of a company-profile save — zero writes (the
 * `OrgBriefDefaultsRefusedError` shape). `profile_moved`: the caller passed
 * an `expectedVersion` and the row's version under the `FOR UPDATE` read is a
 * different one (or the row appeared between the caller's read and this
 * write), so another save landed in between — re-read the document and
 * re-apply the edit on top of it. `latestVersion` is the version the row
 * holds now (0 when there is still no row).
 */
export class CompanyProfileRefusedError extends Error {
  override name = "CompanyProfileRefusedError";
  constructor(
    readonly reason: CompanyProfileRefusalReason,
    readonly expectedVersion: number,
    readonly latestVersion: number,
  ) {
    super(
      `the company profile changed since it was read (expected v${expectedVersion}, now v${latestVersion}); re-read and retry`,
    );
  }
}

/**
 * Read the organization's company profile together with its version. `null`
 * when the organization has not created one yet — version 0 by convention,
 * and indistinguishable from another organization's profile, which the
 * organization predicate makes invisible. The stored document is re-`parse`d
 * on the way out, so callers always hold a valid {@link CompanyProfile}.
 */
export async function getCompanyProfileRecord(
  db: AnyDb,
  context: DisclosureContext,
): Promise<{ profile: CompanyProfile; version: number } | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ profile: organizationProfiles.profile, version: organizationProfiles.version })
      .from(organizationProfiles)
      .where(eq(organizationProfiles.organizationId, context.organizationId))
      .limit(1);
    if (row === undefined) return null;
    return { profile: companyProfileSchema.parse(row.profile), version: row.version };
  });
}

/**
 * The document alone — the projection every reader that renders or exposes
 * the profile (the posting page, search, the first-day face) holds; the
 * version matters only to a surface that writes it back.
 */
export async function getCompanyProfile(
  db: AnyDb,
  context: DisclosureContext,
): Promise<CompanyProfile | null> {
  const record = await getCompanyProfileRecord(db, context);
  return record === null ? null : record.profile;
}

async function readCurrentForUpdate(
  tx: Transaction,
  organizationId: string,
): Promise<{ version: number } | undefined> {
  const [current] = await tx
    .select({ version: organizationProfiles.version })
    .from(organizationProfiles)
    .where(eq(organizationProfiles.organizationId, organizationId))
    .limit(1)
    .for("update");
  return current;
}

/**
 * Save the organization's company profile — the whole document
 * (`UNIQUE(organization_id)` keeps it one row per organization). Partial-merge
 * belongs to the editing surface; this choke point stays whole-document, the
 * `persons.resume` stance.
 *
 * Inside the transaction the current row is read `FOR UPDATE` (serializing
 * concurrent editors). With `expectedVersion` given, a current version other
 * than it refuses {@link CompanyProfileRefusedError} `profile_moved` with
 * zero writes (no row = version 0). Otherwise the document is written and
 * the version becomes `current + 1` (1 for a new row), which is returned.
 * Two first saves racing on an organization with no row yet: the row lock
 * has nothing to hold, so the loser's INSERT finds the winner's row — with an
 * `expectedVersion` that is the same `profile_moved` refusal, without one the
 * latest-wins update the omitted form promises.
 */
export async function saveCompanyProfile(
  db: AnyDb,
  context: DisclosureContext,
  input: { profile: CompanyProfile; expectedVersion?: number },
): Promise<{ version: number }> {
  const profile = companyProfileSchema.parse(input.profile);
  const { organizationId } = context;
  return await withTransaction(db, async (tx) => {
    const current = await readCurrentForUpdate(tx, organizationId);
    const currentVersion = current?.version ?? 0;
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new CompanyProfileRefusedError("profile_moved", input.expectedVersion, currentVersion);
    }
    if (current !== undefined) {
      const version = current.version + 1;
      await tx
        .update(organizationProfiles)
        .set({ profile, version })
        .where(eq(organizationProfiles.organizationId, organizationId));
      return { version };
    }
    const inserted = await tx
      .insert(organizationProfiles)
      .values({ organizationId, profile, version: 1 })
      .onConflictDoNothing({ target: organizationProfiles.organizationId })
      .returning({ version: organizationProfiles.version });
    if (inserted.length > 0) return { version: 1 };
    // A concurrent first save committed between our empty read and this
    // INSERT; its row is now visible and locked for us. No row at all here
    // would mean the winner vanished again, which nothing can do today — an
    // integrity break, never a silent answer.
    const winner = await readCurrentForUpdate(tx, organizationId);
    if (winner === undefined) {
      throw new Error("company profile row vanished between a refused INSERT and its re-read");
    }
    const latestVersion = winner.version;
    if (input.expectedVersion !== undefined) {
      throw new CompanyProfileRefusedError("profile_moved", input.expectedVersion, latestVersion);
    }
    const version = latestVersion + 1;
    await tx
      .update(organizationProfiles)
      .set({ profile, version })
      .where(eq(organizationProfiles.organizationId, organizationId));
    return { version };
  });
}
