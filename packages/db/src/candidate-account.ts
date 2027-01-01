import { lockSelectionOpenings } from "./erased-selection-counts";
import { candidateAccountCloseBeforeSweepSlot, runBeforeWriteHooks } from "@matchwire/edition";
import { and, eq, sql } from "drizzle-orm";
import { resetCandidateProfileToIdentity } from "./candidate-profile";
import { ErasureRefusedError, erasePerson, type NonDbErasureEdges } from "./delete-person";
import { listAccountSweepEdges } from "./erasure-coverage";
import { UUID_PATTERN } from "./ids";
import { deleteCandidateRoleParticipation } from "./messaging";
import { deletePhone } from "./phone-verification";
import { chunks, orgMemberships, persons, profileImportSources, staffAuthUsers } from "./schema";
import { enqueueSmsRecordDeletions } from "./sms-delivery";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * Whether the person stands on the organization side at all: a staff-realm
 * login OR an organization seat (the two normally come and go together —
 * either alone still counts, so a stranded seat keeps the person). The
 * candidate door's fork (ADR-0219): with a seat the candidate account is
 * closed and the person stays; without one the candidate account IS the
 * person and the door erases. Callers pass a session-derived person id.
 */
export async function holdsOrganizationSeat(db: AnyDb, personId: string): Promise<boolean> {
  const [staff] = await db
    .select({ id: staffAuthUsers.id })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.personId, personId))
    .limit(1);
  if (staff !== undefined) return true;
  const [seat] = await db
    .select({ id: orgMemberships.id })
    .from(orgMemberships)
    .where(eq(orgMemberships.personId, personId))
    .limit(1);
  return seat !== undefined;
}

/**
 * What the candidate door did: `erased` = the person had no organization
 * seat, so the whole person went through `erasePerson`; `closed` = the
 * person keeps their seat(s), and only the candidate account was swept.
 */
export type CandidateAccountDeletionOutcome = "erased" | "closed";

/**
 * `imports/…` is the import tray's object-key scheme; every other
 * `profile_import_sources.ref` (inline, URL, the fixed lapras ref) names
 * nothing in object storage.
 */
const STORED_OBJECT_KEY_PREFIX = "imports/";

/**
 * The candidate realm's ONE deletion door (ADR-0219): the transport-facing
 * verb behind the candidate data tab, in one `withTransaction` transaction
 * with the person row locked `FOR UPDATE`.
 *
 * - No organization seat ({@link holdsOrganizationSeat} false): the
 *   candidate account is the person — delegate to `erasePerson`, the
 *   full-erasure choke point, unchanged (the last-admin guard cannot fire:
 *   there is no seat to guard).
 * - A seat exists: CLOSE the candidate account and leave the person and
 *   the organization side standing. Run candidate close hooks inside the
 *   transaction before any deletions. The sweep is what a seat-only staff
 *   member never has, derived from the classification's account axis:
 *   1. the non-DB edge FIRST (the sweep destroys the refs it is
 *      collected from), inside the transaction, fail-closed — the stored
 *      import objects only (the avatar is the person's, shared by the staff
 *      face, and stays);
 *   2. the conversation rows the person holds AS A CANDIDATE, through the
 *      messaging module's own role-aware verb, and the jobs that delete the SMS
 *      provider's records through the SMS module's — only candidates are
 *      sent an SMS, and step 3 deletes the rows that hold the code sends' ids;
 *   3. every `account: "candidate"` table's rows keyed on the person
 *      (`listAccountSweepEdges` — the database carries the children by
 *      CASCADE, exactly as full erasure does; a row that survives the
 *      candidate, the agreement record, has its reference cleared), then
 *      the person-owned retrieval chunks (no FK to derive from);
 *   4. the identity row's candidate-only columns: the verified phone
 *      through its owning verb, then the profile back to the identity-only
 *      document with a fresh version 1.
 *
 * Refuses `person_not_found` with zero writes for a nonexistent or garbage
 * id (no existence oracle). Full erasure of a seat holder is the STAFF
 * door's verb, offered once the candidate account is gone — the person is
 * erased by whichever account closes last.
 */
export async function deleteCandidateAccount(
  db: AnyDb,
  personId: string,
  edges: NonDbErasureEdges,
): Promise<{ outcome: CandidateAccountDeletionOutcome }> {
  if (!UUID_PATTERN.test(personId)) {
    throw new ErasureRefusedError("person_not_found");
  }
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1)
      .for("update");
    if (person === undefined) {
      throw new ErasureRefusedError("person_not_found");
    }
    if (!(await holdsOrganizationSeat(tx, personId))) {
      await erasePerson(tx, personId, edges);
      return { outcome: "erased" };
    }

    const verdict = await runBeforeWriteHooks(candidateAccountCloseBeforeSweepSlot, {
      personId: person.id,
      db: tx,
    });
    if (!verdict.ok) {
      throw new Error(
        `A before-sweep hook of slot "${candidateAccountCloseBeforeSweepSlot.id}" refused the candidate close (${verdict.code}).`,
      );
    }

    const importRefs = await tx
      .select({ ref: profileImportSources.ref, thumbnailRef: profileImportSources.thumbnailRef })
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, personId));
    await edges.deleteStoredObjects(
      importRefs
        .flatMap((row) => [row.ref, ...(row.thumbnailRef === null ? [] : [row.thumbnailRef])])
        .filter((ref) => ref.startsWith(STORED_OBJECT_KEY_PREFIX)),
    );

    await deleteCandidateRoleParticipation(tx, personId);
    await enqueueSmsRecordDeletions(tx, { personId, subjectToken: person.subjectToken });
    const countOpenings = await lockSelectionOpenings(tx, personId);
    // Registry-derived writes, one per candidate-account edge — a DELETE, or
    // the SET NULL a surviving row's candidate reference takes: identifiers
    // come from the classification (which the coverage gate verifies against
    // the schema and the migrations), the value is bound. This is the one
    // deliberate raw-SQL writer — the choke-write sweep cannot see it, and
    // the full-fixture close test is what proves its range instead.
    for (const edge of listAccountSweepEdges("candidate")) {
      const [schemaName, tableName] = edge.table.includes(".")
        ? edge.table.split(".", 2)
        : [undefined, edge.table];
      if (tableName === undefined) continue;
      const relation =
        schemaName === undefined
          ? sql.identifier(tableName)
          : sql`${sql.identifier(schemaName)}.${sql.identifier(tableName)}`;
      const column = sql.identifier(edge.column);
      await tx.execute(
        edge.action === "delete"
          ? sql`DELETE FROM ${relation} WHERE ${column} = ${personId}`
          : sql`UPDATE ${relation} SET ${column} = NULL WHERE ${column} = ${personId}`,
      );
    }
    await tx
      .delete(chunks)
      .where(and(eq(chunks.ownerType, "person"), eq(chunks.ownerId, personId)));
    await countOpenings();
    await deletePhone(tx, { personId });
    await resetCandidateProfileToIdentity(tx, personId);
    return { outcome: "closed" };
  });
}
