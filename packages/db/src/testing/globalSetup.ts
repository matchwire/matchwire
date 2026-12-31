import { buildTemplateDatabase, dropTestDatabases } from "./harness";

/** Vitest globalSetup: build the migrated template once; drop test DBs after. */
export async function setup(): Promise<void> {
  await buildTemplateDatabase();
}

export async function teardown(): Promise<void> {
  await dropTestDatabases();
}
