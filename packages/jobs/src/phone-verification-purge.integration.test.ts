import { closeDb, persons, phoneVerificationRequests } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import type { JobHelpers } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PHONE_VERIFICATION_PURGE_TASK } from "./phone-verification-purge";
import { taskList } from "./tasks";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let t: TestDb;
let savedDatabaseUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  // The registered task body reaches the database through `getDb()`; point it at this file's clone.
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

describe("phone:verification_purge", () => {
  it("the registered task logs one line only when a fire deleted something", async () => {
    const lines: string[] = [];
    const helpers = {
      logger: {
        info: (message: string) => {
          lines.push(message);
        },
        warn: () => {},
        error: () => {},
        debug: () => {},
      },
    } as unknown as JobHelpers;
    const seed = async (name: string, values: { expiresAt: Date; consumedAt?: Date }) => {
      const [person] = await t.db
        .insert(persons)
        .values({
          name,
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name },
          } as CandidateProfile,
        })
        .returning({ id: persons.id });
      if (person === undefined) throw new Error("person insert returned no row");
      await t.db.insert(phoneVerificationRequests).values({
        personId: person.id,
        phone: "+819012345678",
        codeHash: "x",
        contactUse: true,
        ...values,
      });
    };

    await seed("stale", { expiresAt: new Date(Date.now() - 48 * HOUR_MS) });
    await taskList[PHONE_VERIFICATION_PURGE_TASK]?.({}, helpers);
    expect(lines).toEqual([`${PHONE_VERIFICATION_PURGE_TASK} expiredDeleted=1 consumedDeleted=0`]);
    expect(await t.db.select().from(phoneVerificationRequests)).toEqual([]);

    // Nothing left to delete: the second fire stays silent.
    await taskList[PHONE_VERIFICATION_PURGE_TASK]?.({}, helpers);
    expect(lines).toHaveLength(1);

    // A consumed row alone is enough to log.
    await seed("old-consumed", {
      expiresAt: new Date(Date.now() - 8 * DAY_MS),
      consumedAt: new Date(Date.now() - 8 * DAY_MS),
    });
    await taskList[PHONE_VERIFICATION_PURGE_TASK]?.({}, helpers);
    expect(lines).toEqual([
      `${PHONE_VERIFICATION_PURGE_TASK} expiredDeleted=1 consumedDeleted=0`,
      `${PHONE_VERIFICATION_PURGE_TASK} expiredDeleted=0 consumedDeleted=1`,
    ]);
  });
});
