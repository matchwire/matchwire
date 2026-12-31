import { buildTemplateDatabase, dropTestDatabases } from "@matchwire/db/testing";

/** Vitest globalSetup: reuse the ADR-0056 harness (template build + teardown). */
export async function setup(): Promise<void> {
  await buildTemplateDatabase();
}

export async function teardown(): Promise<void> {
  await dropTestDatabases();
}
