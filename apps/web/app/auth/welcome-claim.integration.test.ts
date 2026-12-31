import { candidateAuthVerifications, closeDb } from "@matchwire/db";
import { createTestDb, first, type TestDb } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { newWelcomeClaim, registerWelcomeClaim } from "./welcome-claim.server";

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});

it("collects only expired welcome markers when registering a new claim", async () => {
  const now = new Date("2026-08-22T10:00:00.000Z");
  const expiredWelcome = first(
    await t.db
      .insert(candidateAuthVerifications)
      .values({
        identifier: "welcome:expired-existing-account-request",
        value: "pending",
        expiresAt: new Date(now.getTime() - 1),
      })
      .returning(),
  );
  const activeWelcome = first(
    await t.db
      .insert(candidateAuthVerifications)
      .values({
        identifier: "welcome:active-existing-account-request",
        value: "pending",
        expiresAt: new Date(now.getTime() + 60_000),
      })
      .returning(),
  );
  const unrelated = first(
    await t.db
      .insert(candidateAuthVerifications)
      .values({
        identifier: "reset-password:expired",
        value: "better-auth-owned",
        expiresAt: new Date(now.getTime() - 1),
      })
      .returning(),
  );

  const claim = newWelcomeClaim(now);
  await registerWelcomeClaim(claim, now);

  expect(
    await t.db
      .select({ id: candidateAuthVerifications.id })
      .from(candidateAuthVerifications)
      .where(eq(candidateAuthVerifications.id, expiredWelcome.id)),
  ).toEqual([]);
  expect(
    await t.db
      .select({ id: candidateAuthVerifications.id })
      .from(candidateAuthVerifications)
      .where(eq(candidateAuthVerifications.id, activeWelcome.id)),
  ).toEqual([{ id: activeWelcome.id }]);
  expect(
    await t.db
      .select({ id: candidateAuthVerifications.id })
      .from(candidateAuthVerifications)
      .where(eq(candidateAuthVerifications.id, unrelated.id)),
  ).toEqual([{ id: unrelated.id }]);
  expect(
    await t.db
      .select({ identifier: candidateAuthVerifications.identifier })
      .from(candidateAuthVerifications)
      .where(eq(candidateAuthVerifications.identifier, `welcome:${claim}`)),
  ).toEqual([{ identifier: `welcome:${claim}` }]);
});
