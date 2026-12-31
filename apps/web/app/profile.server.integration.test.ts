import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { createCandidateProfile, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findOrCreatePerson } from "./profile.server";

/**
 * With a real database (ADR-0056), `findOrCreatePerson` normalizes email before
 * both lookup and creation instead of relying on the auth provider to do so,
 * and stores the self-signup mobility default only on the create branch.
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
  await t.db.insert(organizations).values({ name: "organization A" });
});

describe("findOrCreatePerson email normalization", () => {
  it("returns the existing person for a mixed-case variant of their email — no duplicate person", async () => {
    const created = await findOrCreatePerson(t.db, { email: "foo@bar.com" });

    const found = await findOrCreatePerson(t.db, { email: "Foo@Bar.com" });

    expect(found.personId).toBe(created.personId);
    expect(await t.db.select().from(persons)).toHaveLength(1);
  });

  it("creates a new person with the email lowercased", async () => {
    const { personId } = await findOrCreatePerson(t.db, { email: "New.Person@Example.COM" });

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.email).toBe("new.person@example.com");
    expect((person.resume as CandidateProfile).basics).not.toHaveProperty("email");
  });
});

describe("findOrCreatePerson mobility default", () => {
  it("a new self-signup stores open_to_move with openToWork derived by the choke", async () => {
    const { personId } = await findOrCreatePerson(t.db, { email: "fresh@example.com" });

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const resume = person.resume as CandidateProfile;
    expect(resume.mobility).toBe("open_to_move");
    expect(resume.openToWork).toBe(true);
  });

  it("the found branch never writes mobility — an unset profile stays unset on sign-in", async () => {
    // An organization-side creation (shared choke, no default) leaves mobility
    // unset; the person's later first self sign-in must not backfill it.
    const created = await createCandidateProfile(t.db, {
      identityEmail: "org-created@example.com",
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Org Created" },
      },
    });

    const found = await findOrCreatePerson(t.db, { email: "org-created@example.com" });
    expect(found.personId).toBe(created.personId);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, created.personId)));
    const resume = person.resume as CandidateProfile;
    expect(resume.mobility).toBeUndefined();
    expect(resume.openToWork).toBeFalsy();
  });
});

describe("findOrCreatePerson beside another writer of the same email", () => {
  it("another writer's person row committed while the sign-up's create waits on it: the sign-up lands on that person", async () => {
    const email = "signup.race@example.com";
    const other = await t.pool.connect();
    let racing: Promise<{ personId: string }> | undefined;
    let winnerId: string | undefined;
    try {
      await other.query("BEGIN");
      winnerId = (
        await other.query<{ id: string }>(
          "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3::jsonb) RETURNING id",
          [
            "Earlier Creator",
            email,
            JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: {} }),
          ],
        )
      ).rows[0]?.id;
      const holder = (await other.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]
        ?.pid;
      racing = findOrCreatePerson(t.db, { email });
      // The sign-up's insert has reached the uncommitted row and is waiting on it.
      await expect
        .poll(
          async () =>
            (
              await t.pool.query<{ waiting: boolean }>(
                "SELECT count(*) > 0 waiting FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
                [holder],
              )
            ).rows[0]?.waiting,
          { timeout: 5000, interval: 10 },
        )
        .toBe(true);
      await other.query("COMMIT");
    } finally {
      await other.query("ROLLBACK").catch(() => undefined);
      other.release();
      await racing?.catch(() => undefined);
    }

    expect(await racing).toEqual({ personId: winnerId });
    expect(await t.db.select().from(persons).where(eq(persons.email, email))).toHaveLength(1);
  });
});
