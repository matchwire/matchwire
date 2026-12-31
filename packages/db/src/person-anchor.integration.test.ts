import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findOrCreatePersonByEmail } from "./person-anchor";
import { organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { behindUncommitted } from "./testing/lock-race";
import { withTransaction } from "./transaction";

/**
 * Real-database coverage (ADR-0056) of the one person find-or-create: the
 * call that loses the `persons.email` race goes on with the winner's row,
 * inside the transaction it was called from.
 */

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

const document = (name: string) => ({
  resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
});

describe("findOrCreatePersonByEmail", () => {
  it("losing the create race returns the winner's row, and the caller's transaction commits what it writes next", async () => {
    const email = "anchor.race@example.com";
    const { held: winnerId, outcome } = await behindUncommitted(
      t,
      async (tx) =>
        first(
          await tx
            .insert(persons)
            .values({ name: "Earlier Creator", email, ...document("Earlier Creator") })
            .returning({ id: persons.id }),
        ).id,
      (b) =>
        withTransaction(b, async (tx) => {
          const person = await findOrCreatePersonByEmail(tx, email, document("Late Arrival"));
          await tx.insert(organizations).values({ name: "written after the lost race" });
          return person;
        }),
    );

    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toEqual({ personId: winnerId, name: "Earlier Creator", created: false });
    expect(await t.db.select().from(persons).where(eq(persons.email, email))).toHaveLength(1);
    expect(await t.db.select({ name: organizations.name }).from(organizations)).toEqual([
      { name: "written after the lost race" },
    ]);
  });
});
