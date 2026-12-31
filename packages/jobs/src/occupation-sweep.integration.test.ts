import { closeDb, createOccupationFromText, occupations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { isNull, sql } from "drizzle-orm";
import type { JobHelpers } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OCCUPATION_SWEEP_TASK } from "./occupation-sweep";
import { taskList } from "./tasks";

let t: TestDb;
let savedDatabaseUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  // The task body reaches the database through `getDb()`; point it at this file's clone.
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

const TYPED = "Banquet Manager";

/** A row a typed word became, created 25 hours before the database clock. */
async function orphan(): Promise<string> {
  const { id } = await createOccupationFromText(t.db, { text: TYPED });
  await t.db.execute(
    sql`UPDATE ${occupations} SET created_at = statement_timestamp() - interval '25 hours' WHERE id = ${id}`,
  );
  return id;
}

async function userRowCount(): Promise<number> {
  return (
    await t.db.select({ id: occupations.id }).from(occupations).where(isNull(occupations.escoUri))
  ).length;
}

function fakeHelpers(lines: string[]): JobHelpers {
  return {
    logger: {
      info: (message: string) => {
        lines.push(message);
      },
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  } as unknown as JobHelpers;
}

describe("occupation:sweep_unreferenced over a real database (AC13)", () => {
  it("deletes the orphan through the registered task and logs one count line without the typed word; a night with nothing to delete logs nothing", async () => {
    await orphan();
    expect(await userRowCount()).toBe(1);
    const task = taskList[OCCUPATION_SWEEP_TASK];
    if (task === undefined) throw new Error(`${OCCUPATION_SWEEP_TASK} not in taskList`);

    const lines: string[] = [];
    await task({}, fakeHelpers(lines));
    expect(lines).toEqual([`${OCCUPATION_SWEEP_TASK} deleted=1`]);
    expect(lines.join("\n")).not.toContain(TYPED);
    expect(await userRowCount()).toBe(0);

    const quiet: string[] = [];
    await task({}, fakeHelpers(quiet));
    expect(quiet).toEqual([]);
  });
});
