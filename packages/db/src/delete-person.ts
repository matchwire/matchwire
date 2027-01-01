import { lockSelectionOpenings } from "./erased-selection-counts";
import { UUID_PATTERN } from "./ids";
import { personErasureBeforeSweepSlot, runBeforeWriteHooks } from "@matchwire/edition";
import { and, asc, eq, sql } from "drizzle-orm";
import { clearEmailReceiptsForRecipient } from "./email-delivery";
import { guardLastAdmin, LastAdminError } from "./org";
import { deleteOrgSignupRequestsByEmail } from "./org-signup";
import { deleteOrgSourceConnectionsOfErasedPerson } from "./organization-source-connections";
import {
  chunks,
  orgMemberships,
  orgStaffInvitations,
  persons,
  profileImportSources,
} from "./schema";
import { enqueueSmsRecordDeletions } from "./sms-delivery";
import { recountPersonTerms, statedTermColumns } from "./term-aggregates";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * Erase a person. In one transaction, removes:
 *
 * - the person's retrieval `chunks` (`owner_type = 'person'`),
 * - staff invitations addressed to the person's email, across every
 *   organization — a person is service-global, so their erasure clears the
 *   raw email everywhere. The invitee has no FK because the row is keyed to
 *   the inviter, so the sweep is the only edge that clears it,
 * - pending org signup applications addressed to the person's email
 *   (`org_signup_requests` — FK-less pre-account PII; the delete stays in
 *   the owning module via `deleteOrgSignupRequestsByEmail`). A writer
 *   that holds an invitation or an application and then writes a row tied
 *   to a person takes that person's row first — the order `erasePerson`
 *   reaches them in,
 * - every organization's Google Drive connection whose account is proved to be
 *   the person's (`organization_source_connections`, with the address and the
 *   tokens it holds); the delete stays in the owning module via
 *   `deleteOrgSourceConnectionsOfErasedPerson`,
 * - the ids that open the mail and SMS services' own records of the person's
 *   notifications (`email_deliveries.message_id` and `smtp_response`,
 *   `sms_deliveries.provider_message_id`) — set to NULL on rows that stay,
 *   because such a record shows the address or the number; the writes stay
 *   in the owning modules. Each SMS id, and each id of a code SMS
 *   (`sms_code_sends`, rows that go with the person), is first read into a
 *   job that deletes the provider's record after the commit,
 * - their `profile_versions`, `restricted.protected_attributes`, and both
 *   auth realms' users/sessions/accounts (via ON DELETE CASCADE from the
 *   `persons` row),
 * - the `persons` row itself — destroying the `subject_token` ↔ person
 *   mapping,
 * - the person from the counts of the skill, company and certificate names
 *   they stated (`recountPersonTerms`, ADR-0155), and each name that nobody
 *   states any more.
 *
 * Append-only capture rows deliberately SURVIVE: with the mapping gone they
 * are unlinkable pseudonymous events (ADR-0092).
 *
 * Accepts any Drizzle node-postgres database so callers can pass `getDb()`
 * or a test database.
 */
export async function deletePerson(db: AnyDb, personId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [person] = await tx
      .select({ email: persons.email, subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1)
      .for("update");
    await tx
      .delete(chunks)
      .where(and(eq(chunks.ownerType, "person"), eq(chunks.ownerId, personId)));
    if (person !== undefined && person.email !== null) {
      // Compare lowercased values on both sides. Every write path normalizes,
      // but legacy pre-backfill rows and unexpected writes must not leave
      // the invitee's raw email behind. This defends the classification
      // promise in erasure-coverage.ts.
      await tx
        .delete(orgStaffInvitations)
        .where(sql`lower(${orgStaffInvitations.email}) = lower(${person.email})`);
      await deleteOrgSignupRequestsByEmail(tx, person.email);
    }
    // Before the person: the rows that prove an address go with the person.
    await deleteOrgSourceConnectionsOfErasedPerson(tx, personId);
    if (person !== undefined) {
      await clearEmailReceiptsForRecipient(tx, person.subjectToken);
      await enqueueSmsRecordDeletions(tx, { personId, subjectToken: person.subjectToken });
    }
    const countOpenings = await lockSelectionOpenings(tx, personId);
    // The names come from the row the statement deleted, so no write can
    // change them in between. The recount comes last, because it can take the
    // vocabulary lock: `erasePerson` has finished its storage calls by then.
    const [erased] = await tx
      .delete(persons)
      .where(eq(persons.id, personId))
      .returning(statedTermColumns);
    await countOpenings();
    if (erased !== undefined) await recountPersonTerms(tx, { before: erased });
  });
}

/** Why {@link erasePerson} refused — nothing was written either way. */
export type ErasureRefusalReason =
  /**
   * No such person. Nonexistent and garbage ids are indistinguishable,
   * preserving no existence oracle.
   */
  | "person_not_found"
  /**
   * The person is their organization's last admin:
   * CASCADE must not bypass the `LastAdminError` invariant — transfer admin
   * first, then erase.
   */
  | "last_admin";

/** Typed refusal of {@link erasePerson}; zero writes by construction (thrown inside the transaction). */
export class ErasureRefusedError extends Error {
  override name = "ErasureRefusedError";
  constructor(readonly reason: ErasureRefusalReason) {
    super(`erasure refused (${reason})`);
  }
}

/**
 * Erasure edges into person data living OUTSIDE the database (stored resume
 * and avatar objects in S3). A REQUIRED {@link erasePerson} argument: the db
 * package must not depend on `@matchwire/storage`, so the caller injects the
 * deletion — and the required parameter keeps the choke point structural (a
 * caller cannot compile without deciding it). Implementations must be
 * idempotent and fail-closed: a thrown error aborts the surrounding
 * transaction, leaving the database intact and the erasure retryable;
 * external deletes that already happened are harmless (the objects were to
 * be deleted anyway).
 * The production implementation is the web tier's `createNonDbErasureEdges`;
 * tests pass fakes.
 */
export interface NonDbErasureEdges {
  /** Delete the stored objects (S3 keys collected from `profile_import_sources.ref` + `thumbnail_ref` + `persons.avatar_ref` + `persons.avatar_display_ref`). May receive an empty list. */
  deleteStoredObjects(keys: readonly string[]): Promise<void>;
}

/**
 * `profile_import_sources.ref` and `thumbnail_ref` values that name a stored
 * object all live under this key prefix (the import tray's upload scheme —
 * thumbnails under its `…/thumbnails/` segment); `inline:*`, URLs, and the
 * fixed `lapras` ref have nothing in object storage to delete.
 */
const STORED_OBJECT_KEY_PREFIX = "imports/";

/**
 * `persons.avatar_ref` / `avatar_display_ref` values that name a stored
 * object all live under this key prefix (the avatar upload scheme, ADR-0157;
 * the worker raster, ADR-0158); the guard keeps a corrupted ref from ever
 * steering the edge outside the avatar namespace.
 */
const AVATAR_OBJECT_KEY_PREFIX = "avatars/";

/**
 * Lock the person, then admin memberships by organization and row ID. Check every
 * organization for its last admin before any external deletion. Run edition hooks and
 * delete resume and avatar objects before the sweep destroys their references. On
 * failure, roll back the database work and allow retry. Revoke credentials and enqueue
 * provider message deletions in the same transaction. The provider cleanup runs after
 * commit. Apply the erasure classifications to retained events (ADR-0092).
 */
export async function erasePerson(
  db: AnyDb,
  personId: string,
  edges: NonDbErasureEdges,
): Promise<void> {
  if (!UUID_PATTERN.test(personId)) {
    // Same refusal as a nonexistent id, before the DB can raise on the cast.
    throw new ErasureRefusedError("person_not_found");
  }
  await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({
        id: persons.id,
        subjectToken: persons.subjectToken,
        avatarRef: persons.avatarRef,
        avatarDisplayRef: persons.avatarDisplayRef,
      })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1)
      .for("update");
    if (person === undefined) {
      throw new ErasureRefusedError("person_not_found");
    }
    // Erasure cascades the person's memberships in EVERY organization, so
    // the last-admin invariant is guarded per admin membership, never per a
    // caller-supplied organization. This read takes no lock: the guard locks
    // each organization's admin rows — the person's own among them — in row
    // id order, and a row of the person's held ahead of that statement would
    // be taken out of that order, against a removal in the same organization.
    // The organizations come back in id order, so two people who administer
    // the same organizations and erase themselves together start at the same
    // one. The guard decides on the rows it locks: an organization the person
    // stopped administering after this read costs one guard statement and
    // refuses nothing. A seat raised to admin after this read stays outside the guard
    // — the same window every guard caller has for a new admin; the
    // person-row lock above keeps a new seat from appearing at all.
    const adminOrgs = await tx
      .select({ organizationId: orgMemberships.organizationId })
      .from(orgMemberships)
      .where(and(eq(orgMemberships.personId, personId), eq(orgMemberships.role, "admin")))
      .orderBy(asc(orgMemberships.organizationId));
    try {
      for (const org of adminOrgs) {
        await guardLastAdmin(tx, org.organizationId, personId);
      }
    } catch (error) {
      if (error instanceof LastAdminError) {
        throw new ErasureRefusedError("last_admin");
      }
      throw error;
    }
    // Every credential a module minted on this subject token, in EVERY
    // organization: erasure destroys the person, and a credential surviving
    // in some other organization would keep authenticating a human who no
    // longer exists. The subject token IS the person's identity to a store,
    // so it is what the hooks are handed — with this
    // transaction, which a hook writes through: a second connection taken
    // here would wait on the pool while this one holds the person's row.
    const verdict = await runBeforeWriteHooks(personErasureBeforeSweepSlot, {
      personId,
      subjectToken: person.subjectToken,
      db: tx,
    });
    if (!verdict.ok) {
      // A module has no standing to keep a person: its refusal is a failure
      // of this attempt, not an ErasureRefusedError — the transaction rolls
      // back untouched and the erasure is retried.
      throw new Error(
        `A before-sweep hook of slot "${personErasureBeforeSweepSlot.id}" refused the erasure ` +
          `(${verdict.code}) — nothing was erased; retry once the module's condition clears.`,
      );
    }
    // The non-DB edge runs before the sweep (the sweep destroys the rows the
    // deletions are collected from) and inside the transaction: on an edge
    // failure the DB rolls back untouched and the erasure is retryable —
    // never "rows gone, object refs lost, orphans forever". External I/O
    // inside the open transaction is bounded: one person's import and avatar
    // refs.
    const importRefs = await tx
      .select({ ref: profileImportSources.ref, thumbnailRef: profileImportSources.thumbnailRef })
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, personId));
    await edges.deleteStoredObjects([
      ...importRefs
        .flatMap((row) => [row.ref, ...(row.thumbnailRef === null ? [] : [row.thumbnailRef])])
        .filter((ref) => ref.startsWith(STORED_OBJECT_KEY_PREFIX)),
      ...[person.avatarRef, person.avatarDisplayRef].filter(
        (ref): ref is string => ref?.startsWith(AVATAR_OBJECT_KEY_PREFIX) === true,
      ),
    ]);
    await deletePerson(tx, personId);
  });
}
