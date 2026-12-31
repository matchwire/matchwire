import { randomUUID } from "node:crypto";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClientAssertions,
  candidateAuthOauthClients,
  candidateAuthOauthConsents,
  candidateAuthUsers,
  closeDb,
  hashOAuthToken,
  organizations,
  persons,
  staffAuthOauthAccessTokens,
  staffAuthOauthClientAssertions,
  staffAuthOauthClients,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { JobHelpers } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OAUTH_TOKEN_PURGE_TASK } from "./oauth-token-purge";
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

describe("oauth:token_purge", () => {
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
    const seeded = <T>(row: T | undefined): T => {
      if (row === undefined) throw new Error("seat seed failed");
      return row;
    };
    const person = seeded(
      (
        await t.db
          .insert(persons)
          .values({
            name: "Task Person",
            email: `task-${randomUUID()}@example.com`,
            resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Task Person" } },
          })
          .returning()
      )[0],
    );
    const candidateUser = seeded(
      (
        await t.db
          .insert(candidateAuthUsers)
          .values({
            personId: person.id,
            name: "Task Person",
            email: `tcu-${randomUUID()}@example.com`,
          })
          .returning()
      )[0],
    );
    const candidateClient = seeded(
      (
        await t.db
          .insert(candidateAuthOauthClients)
          .values({
            name: "Task Client",
            clientId: `task-client-${randomUUID()}`,
            redirectUris: ["https://client.example/callback"],
          })
          .returning()
      )[0],
    );
    const organization = seeded(
      (await t.db.insert(organizations).values({ name: "Task Org" }).returning())[0],
    );
    const staffUser = seeded(
      (
        await t.db
          .insert(staffAuthUsers)
          .values({
            personId: person.id,
            organizationId: organization.id,
            name: "Task Person",
            email: `tsu-${randomUUID()}@example.com`,
          })
          .returning()
      )[0],
    );
    const staffClient = seeded(
      (
        await t.db
          .insert(staffAuthOauthClients)
          .values({
            name: "Task Org Client",
            clientId: `task-org-client-${randomUUID()}`,
            redirectUris: ["https://client.example/callback"],
          })
          .returning()
      )[0],
    );
    const closed = new Date(Date.now() - 8 * DAY_MS);
    await t.db.insert(candidateAuthOauthAccessTokens).values({
      token: hashOAuthToken("candidate-residue"),
      expiresAt: closed,
      clientId: candidateClient.clientId,
      userId: candidateUser.id,
      scopes: ["profile:read"],
    });
    await t.db.insert(staffAuthOauthAccessTokens).values({
      token: hashOAuthToken("staff-residue"),
      expiresAt: closed,
      clientId: staffClient.clientId,
      userId: staffUser.id,
      scopes: ["posting:read"],
    });

    await taskList[OAUTH_TOKEN_PURGE_TASK]?.({}, helpers);
    expect(lines).toEqual([
      `${OAUTH_TOKEN_PURGE_TASK} candidateTokensDeleted=1 staffTokensDeleted=1 candidateConsentsDeleted=0 staffConsentsDeleted=0 candidateAssertionsDeleted=0 staffAssertionsDeleted=0`,
    ]);
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toEqual([]);
    expect(await t.db.select().from(staffAuthOauthAccessTokens)).toEqual([]);

    // Nothing left to delete: the second fire stays silent.
    await taskList[OAUTH_TOKEN_PURGE_TASK]?.({}, helpers);
    expect(lines).toHaveLength(1);

    // A superseded consent alone is enough to log.
    await t.db.insert(candidateAuthOauthConsents).values([
      {
        clientId: candidateClient.clientId,
        userId: candidateUser.id,
        scopes: ["profile:read"],
        createdAt: new Date(Date.now() - 2 * DAY_MS),
      },
      {
        clientId: candidateClient.clientId,
        userId: candidateUser.id,
        scopes: ["profile:read"],
        createdAt: new Date(Date.now() - DAY_MS),
      },
    ]);
    await taskList[OAUTH_TOKEN_PURGE_TASK]?.({}, helpers);
    expect(lines).toEqual([
      `${OAUTH_TOKEN_PURGE_TASK} candidateTokensDeleted=1 staffTokensDeleted=1 candidateConsentsDeleted=0 staffConsentsDeleted=0 candidateAssertionsDeleted=0 staffAssertionsDeleted=0`,
      `${OAUTH_TOKEN_PURGE_TASK} candidateTokensDeleted=0 staffTokensDeleted=0 candidateConsentsDeleted=1 staffConsentsDeleted=0 candidateAssertionsDeleted=0 staffAssertionsDeleted=0`,
    ]);

    // So is an expired client assertion, in either realm.
    await t.db
      .insert(candidateAuthOauthClientAssertions)
      .values({ id: "candidate-assertion", expiresAt: closed });
    await taskList[OAUTH_TOKEN_PURGE_TASK]?.({}, helpers);
    await t.db
      .insert(staffAuthOauthClientAssertions)
      .values({ id: "staff-assertion", expiresAt: closed });
    await taskList[OAUTH_TOKEN_PURGE_TASK]?.({}, helpers);
    expect(lines.slice(2)).toEqual([
      `${OAUTH_TOKEN_PURGE_TASK} candidateTokensDeleted=0 staffTokensDeleted=0 candidateConsentsDeleted=0 staffConsentsDeleted=0 candidateAssertionsDeleted=1 staffAssertionsDeleted=0`,
      `${OAUTH_TOKEN_PURGE_TASK} candidateTokensDeleted=0 staffTokensDeleted=0 candidateConsentsDeleted=0 staffConsentsDeleted=0 candidateAssertionsDeleted=0 staffAssertionsDeleted=1`,
    ]);
  });
});
