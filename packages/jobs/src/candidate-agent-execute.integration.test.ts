import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { runOnce } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { CANDIDATE_AGENT_EXECUTE_TASK } from "./candidate-agent-execute";
import { taskList } from "./tasks";
import { expectQueueDrained } from "./testing/queue-drain";

let t: TestDb;
let savedDatabaseUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
  await closeDb();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  first(await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning());
});

describe("agent:candidate_execute wiring (R1)", () => {
  it("completes one real worker pass through the production task list", async () => {
    await t.db.execute(
      sql`SELECT graphile_worker.add_job(${CANDIDATE_AGENT_EXECUTE_TASK}, run_at => now())`,
    );

    await runOnce({ connectionString: t.url, concurrency: 1 }, taskList);

    await expectQueueDrained(t.db);
  });
});
