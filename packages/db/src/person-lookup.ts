import { eq, inArray } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { persons } from "./schema";
import type { Transaction } from "./transaction";

/**
 * Shared person resolution is the one lookup core behind the modules'
 * `person_not_found` refusals. Persons are service-global, so the id alone
 * identifies the row. Returns `undefined` for garbage and nonexistent ids
 * alike; the caller throws its OWN typed refusal, so per-module error
 * vocabularies stay intact and no existence oracle leaks.
 */
export async function findPerson(
  tx: Transaction,
  personId: string,
): Promise<{ id: string; subjectToken: string } | undefined> {
  if (!UUID_PATTERN.test(personId)) return undefined;
  const [person] = await tx
    .select({ id: persons.id, subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  return person;
}

/** Resolve distinct tokens in input order. The caller must still check staff visibility. */
export async function personIdsForTokens(
  tx: Transaction,
  tokens: readonly string[],
): Promise<string[] | undefined> {
  if (!tokens.every((token) => UUID_PATTERN.test(token))) return undefined;
  const unique = [...new Set(tokens.map((token) => token.toLowerCase()))];
  const rows = await tx
    .select({ id: persons.id, token: persons.subjectToken })
    .from(persons)
    .where(inArray(persons.subjectToken, unique));
  const byToken = new Map(rows.map((row) => [row.token, row.id]));
  const ids: string[] = [];
  for (const token of unique) {
    const id = byToken.get(token);
    if (id === undefined) return undefined;
    ids.push(id);
  }
  return ids;
}
