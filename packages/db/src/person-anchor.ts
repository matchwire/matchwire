import { eq } from "drizzle-orm";
import {
  type CreateCandidateProfileInput,
  createCandidateProfile,
  DuplicatePersonEmailError,
} from "./candidate-profile";
import { persons } from "./schema";
import type { AnyDb, Transaction } from "./transaction";

export interface PersonAnchor {
  personId: string;
  /** The found row's stored display name, or the name this call handed the create. */
  name: string;
  /** `true` only when this call wrote the row. */
  created: boolean;
}

/**
 * Find the person holding `email`, or create one through
 * `createCandidateProfile` — the one find-or-create every entrance that
 * anchors a login to a person goes through (ADR-0064: one email, one person).
 *
 * The find takes the row it finds ({@link holdPersonRowByEmail}), so it
 * waits on an erasure that already holds that person: once the erasure has
 * committed there is no row and this call creates a new person; an erasure
 * that was refused or rolled back leaves the row, and this call finds it.
 * Inside a transaction the row stays taken until the transaction ends, so a
 * caller that goes on to write a row pointing at the person (a seat, a
 * login) does not lose the person in between; on a plain handle it is let go
 * when the find's statement ends.
 *
 * Two writers can both miss the find. The loser's insert waits on the
 * winner's uncommitted row and is refused by `persons_email_unique` only once
 * the winner has COMMITTED (a winner that rolls back lets the insert
 * through), so under READ COMMITTED the re-read below sees the winner's row.
 * The create is a savepoint when `db` is a transaction (`withTransaction`):
 * the refusal rolls back the savepoint alone, and the caller's transaction
 * goes on with the winner's person. A found row's contents are never
 * written — `create` is used only by the call that inserts.
 *
 * `email` is used as given for both the find and the create: each caller
 * normalizes its own input first. The duplicate refusal with no row on the
 * re-read (the winner was erased in between) is rethrown as it came.
 */
export async function findOrCreatePersonByEmail(
  db: AnyDb | Transaction,
  email: string,
  create: Omit<CreateCandidateProfileInput, "identityEmail">,
): Promise<PersonAnchor> {
  const find = () => holdPersonRowByEmail(db, email);
  const existing = await find();
  if (existing !== undefined) {
    return { personId: existing.id, name: existing.name, created: false };
  }
  try {
    const created = await createCandidateProfile(db, { ...create, identityEmail: email });
    return { personId: created.personId, name: create.resume.basics.name ?? "", created: true };
  } catch (error) {
    if (!(error instanceof DuplicatePersonEmailError)) throw error;
    const raced = await find();
    if (raced === undefined) throw error;
    return { personId: raced.id, name: raced.name, created: false };
  }
}

/**
 * Take the row of the person holding `email` — `FOR KEY SHARE`, what a
 * foreign key's check takes — and return it, or `undefined` when there is
 * none. This is the one statement that takes a person's row by address:
 * {@link findOrCreatePersonByEmail} finds through it, and a writer that
 * locks a row an erasure clears by address (an invitation, an organization
 * signup application) calls it first: the erasure takes the person's row
 * before anything else and reaches those rows in its sweep, so the person's
 * row comes first here too. A writer that takes the row `FOR UPDATE` by id
 * (an erasure or an account deletion, and a save of the person's profile
 * among others), deletes it or rewrites its key waits on this, as it waits
 * on a foreign key's check, and this waits on such a writer; an `UPDATE`
 * that takes no row lock first and leaves the key alone does not. A
 * transaction holds the row until it ends; a plain handle only for this
 * statement.
 */
export async function holdPersonRowByEmail(
  db: AnyDb | Transaction,
  email: string,
): Promise<{ id: string; name: string } | undefined> {
  const [row] = await db
    .select({ id: persons.id, name: persons.name })
    .from(persons)
    .where(eq(persons.email, email))
    .limit(1)
    .for("key share");
  return row;
}

/**
 * Take the row of the person with this id, as {@link holdPersonRowByEmail}
 * does by address, and answer whether there is one. For a writer whose row an
 * erasure must see although it stores no person id.
 */
export async function holdPersonRow(tx: Transaction, personId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1)
    .for("key share");
  return row !== undefined;
}
