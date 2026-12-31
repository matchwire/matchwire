import { randomUUID } from "node:crypto";
import { closeDb, orgSignupRequests } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { JobHelpers } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ORG_SIGNUP_PURGE_TASK } from "./org-signup-purge";
import { taskList } from "./tasks";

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

describe("org:signup_purge", () => {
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
    await t.db.insert(orgSignupRequests).values({
      companyName: "purge",
      founderName: "purge",
      locale: "en",
      tokenHash: randomUUID(),
      email: "stale@example.com",
      expiresAt: new Date(Date.now() - 48 * HOUR_MS),
    });

    await taskList[ORG_SIGNUP_PURGE_TASK]?.({}, helpers);
    expect(lines).toEqual([`${ORG_SIGNUP_PURGE_TASK} expiredDeleted=1 consumedDeleted=0`]);
    expect(await t.db.select().from(orgSignupRequests)).toEqual([]);

    // Nothing left to delete: the second fire stays silent.
    await taskList[ORG_SIGNUP_PURGE_TASK]?.({}, helpers);
    expect(lines).toHaveLength(1);

    // A consumed row alone is enough to log.
    await t.db.insert(orgSignupRequests).values({
      companyName: "purge",
      founderName: "purge",
      locale: "en",
      tokenHash: randomUUID(),
      email: "old-consumed@example.com",
      expiresAt: new Date(Date.now() - 8 * DAY_MS),
      consumedAt: new Date(Date.now() - 8 * DAY_MS),
    });
    await taskList[ORG_SIGNUP_PURGE_TASK]?.({}, helpers);
    expect(lines).toEqual([
      `${ORG_SIGNUP_PURGE_TASK} expiredDeleted=1 consumedDeleted=0`,
      `${ORG_SIGNUP_PURGE_TASK} expiredDeleted=0 consumedDeleted=1`,
    ]);
  });
});
