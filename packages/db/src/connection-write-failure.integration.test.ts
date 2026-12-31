import type { CandidateProfile } from "@matchwire/schema";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ConnectionGrant, ConnectionWriteError } from "./connection-grant";
import {
  markOrgSourceConnectionInvalid,
  updateOrgSourceConnectionTokens,
  upsertOrgSourceConnection,
} from "./organization-source-connections";
import {
  markPersonCalendarConnectionInvalid,
  updatePersonCalendarConnectionTokens,
  upsertPersonCalendarConnection,
} from "./person-calendar-connections";
import {
  organizationSourceConnections,
  organizations,
  personCalendarConnections,
  persons,
} from "./schema";
import { everyStringOf } from "./testing/error-text";
import {
  createTestDb,
  first,
  REFUSED_TOKEN_CONSTRAINT,
  type TestDb,
  truncateAll,
  whileAccessTokenRefused,
} from "./testing/harness";

/**
 * The six statements that write a connection row, each made to fail against
 * a real database: a temporary CHECK refuses the fake token, so the driver's
 * error carries it twice — in the statement's arguments, and in the server's
 * `detail` ("Failing row contains …"). What the choke throws holds neither.
 */

const FAKE_TOKEN_NOT_A_CREDENTIAL = "FAKE-TEST-TOKEN.not-a-real-credential";

const RESUME = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Candidate" },
} as unknown as CandidateProfile;

let t: TestDb;
let organizationId: string;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
  personId = first(
    await t.db.insert(persons).values({ name: "Hana Candidate", resume: RESUME }).returning(),
  ).id;
});

interface Tokens {
  accessToken: string;
  refreshToken: string | null;
}

/** One connection table, reduced to the three writes and the row they act on. */
interface ConnectionTable {
  name: "organization_source_connections" | "person_calendar_connections";
  connect(tokens: Tokens): Promise<{ id: string }>;
  refresh(id: string, judged: ConnectionGrant, accessToken: string): Promise<unknown>;
  markInvalid(id: string, judged: ConnectionGrant): Promise<unknown>;
  /** Put the fake token on the stored row, as a refresh that landed earlier would have. */
  storeFakeToken(id: string): Promise<void>;
  rows(): Promise<unknown[]>;
}

const organizationSource: ConnectionTable = {
  name: "organization_source_connections",
  connect: (tokens) =>
    upsertOrgSourceConnection(
      t.db,
      { organizationId },
      { provider: "google_drive", accountLabel: "recruiting@example.com", ...tokens },
    ),
  refresh: (_id, judged, accessToken) =>
    updateOrgSourceConnectionTokens(t.db, { organizationId }, "google_drive", judged, {
      accessToken,
    }),
  markInvalid: (_id, judged) =>
    markOrgSourceConnectionInvalid(t.db, { organizationId }, "google_drive", judged),
  storeFakeToken: async (id) => {
    await t.db
      .update(organizationSourceConnections)
      .set({ accessToken: FAKE_TOKEN_NOT_A_CREDENTIAL })
      .where(eq(organizationSourceConnections.id, id));
  },
  rows: () => t.db.select().from(organizationSourceConnections),
};

const personCalendar: ConnectionTable = {
  name: "person_calendar_connections",
  connect: (tokens) =>
    upsertPersonCalendarConnection(t.db, {
      personId,
      provider: "google_calendar",
      externalAccountId: "google-sub-1",
      accountEmail: "hanako@example.com",
      ...tokens,
    }),
  refresh: (connectionId, judged, accessToken) =>
    updatePersonCalendarConnectionTokens(t.db, {
      personId,
      connectionId,
      judged,
      tokens: { accessToken },
    }),
  markInvalid: (connectionId, judged) =>
    markPersonCalendarConnectionInvalid(t.db, { personId, connectionId, judged }),
  storeFakeToken: async (id) => {
    await t.db
      .update(personCalendarConnections)
      .set({ accessToken: FAKE_TOKEN_NOT_A_CREDENTIAL })
      .where(eq(personCalendarConnections.id, id));
  },
  rows: () => t.db.select().from(personCalendarConnections),
};

const STORED: Tokens = { accessToken: "stored-access", refreshToken: "stored-refresh" };

/** What `write` threw while the table refused any row holding the fake token. */
function whileRefused(table: ConnectionTable, write: () => Promise<unknown>): Promise<unknown> {
  return whileAccessTokenRefused(t.db, table.name, FAKE_TOKEN_NOT_A_CREDENTIAL, () =>
    write().then(
      () => {
        throw new Error("the write was expected to fail");
      },
      (error: unknown) => error,
    ),
  );
}

function expectTokenFree(table: ConnectionTable, thrown: unknown) {
  expect(
    everyStringOf(thrown).filter((text) => text.includes(FAKE_TOKEN_NOT_A_CREDENTIAL)),
  ).toEqual([]);
  expect(thrown).toBeInstanceOf(ConnectionWriteError);
  const { message } = thrown as ConnectionWriteError;
  expect(message).toContain(
    `write to ${table.name} failed, code 23514, constraint ${REFUSED_TOKEN_CONSTRAINT}`,
  );
  expect(message).toContain(`"${table.name}"`);
  expect(message).toContain("$1");
}

describe.each([organizationSource, personCalendar])("a failed write to $name", (table) => {
  it("the save on connect: the error holds no token and the stored row stays", async () => {
    await table.connect(STORED);
    const before = await table.rows();
    const thrown = await whileRefused(table, () =>
      table.connect({
        accessToken: FAKE_TOKEN_NOT_A_CREDENTIAL,
        refreshToken: `${FAKE_TOKEN_NOT_A_CREDENTIAL}.refresh`,
      }),
    );
    expectTokenFree(table, thrown);
    expect(await table.rows()).toEqual(before);
  });

  it("the save of a refreshed token: the error holds no token and the stored row stays", async () => {
    const { id } = await table.connect(STORED);
    const before = await table.rows();
    const thrown = await whileRefused(table, () =>
      table.refresh(id, STORED, FAKE_TOKEN_NOT_A_CREDENTIAL),
    );
    expectTokenFree(table, thrown);
    expect(await table.rows()).toEqual(before);
  });

  it("the invalid mark, whose statement takes no token: the error holds none of the row's", async () => {
    const { id } = await table.connect(STORED);
    await table.storeFakeToken(id);
    const before = await table.rows();
    const thrown = await whileRefused(table, () => table.markInvalid(id, STORED));
    expectTokenFree(table, thrown);
    expect(await table.rows()).toEqual(before);
  });
});
