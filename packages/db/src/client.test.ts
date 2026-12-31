import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { closeDb, getDb } from "./client";

afterEach(async () => {
  await closeDb();
  vi.unstubAllEnvs();
});

it("getDb() builds its pool with the ten-second acquire bound", () => {
  // Nothing connects until a query is sent.
  vi.stubEnv("DATABASE_URL", "postgresql://nobody@127.0.0.1:1/none");
  // drizzle keeps the pool it was built on as `$client`.
  const { $client } = getDb() as unknown as { $client: Pool };
  expect($client.options.connectionTimeoutMillis).toBe(10_000);
});
