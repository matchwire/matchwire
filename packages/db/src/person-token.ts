import { eq } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { persons } from "./schema";
import type { Transaction } from "./transaction";

/**
 * Keep this lookup in a leaf module. Shared read models need it without importing
 * notifications and creating a dependency cycle. Return null for both erased and unknown
 * people.
 */
export async function personTokenInTx(tx: Transaction, personId: string): Promise<string | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  return person?.subjectToken ?? null;
}
