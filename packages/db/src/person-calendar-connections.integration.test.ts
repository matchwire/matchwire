import type { CandidateProfile } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CalendarConnectionRefusedError,
  deletePersonCalendarConnection,
  listPersonCalendarConnectionRows,
  listPersonCalendarConnections,
  markPersonCalendarConnectionInvalid,
  type NewPersonCalendarConnection,
  updatePersonCalendarConnectionTokens,
  upsertPersonCalendarConnection,
} from "./person-calendar-connections";
import { isUniqueViolation } from "./pg-errors";
import { personCalendarConnections, persons } from "./schema";
import {
  createTestDb,
  first,
  futureSlotStart,
  type TestDatabase,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { waitForLockWaiters } from "./testing/lock-waiters";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const ACCOUNT_UNIQUE = "person_calendar_connections_person_provider_account_unique";

const RESUME = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Candidate" },
} as unknown as CandidateProfile;

let t: TestDb;
let personId: string;
let otherPersonId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  personId = first(
    await t.db
      .insert(persons)
      .values({ name: "Hana Candidate", email: "hanako@example.com", resume: RESUME })
      .returning(),
  ).id;
  otherPersonId = first(
    await t.db
      .insert(persons)
      .values({ name: "Taro Other", email: "taro@example.com", resume: RESUME })
      .returning(),
  ).id;
});

function googleConnection(
  overrides: Partial<NewPersonCalendarConnection> = {},
): NewPersonCalendarConnection {
  return {
    personId,
    provider: "google_calendar",
    externalAccountId: "google-sub-1",
    accountEmail: "hanako@gmail.com",
    accessToken: "ya29.secret-access",
    refreshToken: "1//secret-refresh",
    accessTokenExpiresAt: futureSlotStart(1),
    scope: "openid email https://www.googleapis.com/auth/calendar.freebusy",
    ...overrides,
  };
}

const OLD_GRANT = { accessToken: "fake-old-access", refreshToken: "fake-old-refresh" };
const NEW_GRANT = { accessToken: "fake-new-access", refreshToken: "fake-new-refresh" };

/**
 * Land a same-account reconnect while `write` waits on the row lock: the
 * reconnect holds the row inside an open transaction, the writer is counted
 * as one lock waiter, and only then does the reconnect commit.
 */
async function behindReconnect<T>(
  reconnect: NewPersonCalendarConnection,
  write: (other: TestDatabase) => Promise<T>,
): Promise<T> {
  let pending: Promise<T> | undefined;
  await t.db.transaction(async (tx) => {
    await upsertPersonCalendarConnection(tx, reconnect);
    pending = write(t.other);
    pending.catch(() => undefined);
    await waitForLockWaiters(t.other, 1);
  });
  if (pending === undefined) throw new Error("the writer never started");
  return await pending;
}

describe("upsertPersonCalendarConnection", () => {
  it("creates one row per (person, provider, account) and replaces it on reconnect, clearing invalid_at", async () => {
    const created = await upsertPersonCalendarConnection(t.db, googleConnection());
    expect(created.provider).toBe("google_calendar");
    expect(created.accountEmail).toBe("hanako@gmail.com");

    await markPersonCalendarConnectionInvalid(t.db, {
      personId,
      connectionId: created.id,
      judged: created,
    });
    const reconnected = await upsertPersonCalendarConnection(
      t.db,
      googleConnection({ accessToken: "ya29.rotated", accountEmail: "renamed@gmail.com" }),
    );
    expect(reconnected.id).toBe(created.id);
    expect(reconnected.accessToken).toBe("ya29.rotated");
    expect(reconnected.accountEmail).toBe("renamed@gmail.com");
    expect(reconnected.invalidAt).toBeNull();
    expect(await t.db.select().from(personCalendarConnections)).toHaveLength(1);
  });

  it("holds several accounts per person — a different sub adds a second row", async () => {
    await upsertPersonCalendarConnection(t.db, googleConnection());
    await upsertPersonCalendarConnection(
      t.db,
      googleConnection({ externalAccountId: "google-sub-2", accountEmail: "work@example.co.jp" }),
    );
    const views = await listPersonCalendarConnections(t.db, personId);
    expect(views).toHaveLength(2);
    expect(views.map((view) => view.accountEmail)).toEqual([
      "hanako@gmail.com",
      "work@example.co.jp",
    ]);

    const replay = await t.db
      .insert(personCalendarConnections)
      .values({
        personId,
        provider: "google_calendar",
        externalAccountId: "google-sub-1",
        accountEmail: "dup@gmail.com",
        accessToken: "dup",
      })
      .catch((error: unknown) => error);
    expect(isUniqueViolation(replay, ACCOUNT_UNIQUE)).toBe(true);
  });

  it("refuses an invisible person as ONE indistinguishable refusal, writing nothing", async () => {
    const garbage = await upsertPersonCalendarConnection(
      t.db,
      googleConnection({ personId: "not-a-uuid" }),
    ).catch((error: unknown) => error);
    const nonexistent = await upsertPersonCalendarConnection(
      t.db,
      googleConnection({ personId: "00000000-0000-4000-8000-000000000000" }),
    ).catch((error: unknown) => error);
    for (const refusal of [garbage, nonexistent]) {
      expect(refusal).toBeInstanceOf(CalendarConnectionRefusedError);
      expect((refusal as CalendarConnectionRefusedError).reason).toBe("person_not_found");
      expect((refusal as CalendarConnectionRefusedError).message).toBe(
        (garbage as CalendarConnectionRefusedError).message,
      );
    }
    expect(await t.db.select().from(personCalendarConnections)).toHaveLength(0);
  });

  it("refuses an import-axis provider before any write — the enums never conflate", async () => {
    await expect(
      upsertPersonCalendarConnection(
        t.db,
        googleConnection({
          provider: "google_drive" as NewPersonCalendarConnection["provider"],
        }),
      ),
    ).rejects.toThrow();
    expect(await t.db.select().from(personCalendarConnections)).toHaveLength(0);
  });
});

describe("reads", () => {
  it("list projects the token-free view ONLY — no token member in shape or value", async () => {
    await upsertPersonCalendarConnection(t.db, googleConnection());
    const views = await listPersonCalendarConnections(t.db, personId);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      provider: "google_calendar",
      accountEmail: "hanako@gmail.com",
      invalid: false,
    });
    // Shape: exactly the four view members, nothing rides along.
    expect(Object.keys(first(views)).sort()).toEqual(["accountEmail", "id", "invalid", "provider"]);
    // Value: token material never rides the view projection.
    const serialized = JSON.stringify(views);
    expect(serialized).not.toContain("secret-access");
    expect(serialized).not.toContain("secret-refresh");
    expect(serialized.toLowerCase()).not.toContain("token");

    expect(await listPersonCalendarConnections(t.db, otherPersonId)).toHaveLength(0);
  });

  it("answers [] for a garbage or unknown person id — reads never throw", async () => {
    expect(await listPersonCalendarConnections(t.db, "not-a-uuid")).toEqual([]);
    expect(
      await listPersonCalendarConnections(t.db, "00000000-0000-4000-8000-000000000000"),
    ).toEqual([]);
    expect(await listPersonCalendarConnectionRows(t.db, "not-a-uuid")).toEqual([]);
  });

  it("the full-row read carries tokens for the server-side paths, person-scoped", async () => {
    await upsertPersonCalendarConnection(t.db, googleConnection());
    const rows = await listPersonCalendarConnectionRows(t.db, personId);
    expect(rows[0]?.accessToken).toBe("ya29.secret-access");
    expect(await listPersonCalendarConnectionRows(t.db, otherPersonId)).toHaveLength(0);
  });
});

describe("updatePersonCalendarConnectionTokens", () => {
  it("rotates the access token under FOR UPDATE, keeping omitted fields", async () => {
    const created = await upsertPersonCalendarConnection(t.db, googleConnection());
    const write = await updatePersonCalendarConnectionTokens(t.db, {
      personId,
      connectionId: created.id,
      judged: created,
      tokens: {
        accessToken: "ya29.fresh",
        accessTokenExpiresAt: futureSlotStart(2),
      },
    });
    expect(write?.landed).toBe(true);
    expect(write?.row.accessToken).toBe("ya29.fresh");
    expect(write?.row.refreshToken).toBe("1//secret-refresh");
    expect(write?.row.accessTokenExpiresAt).toEqual(futureSlotStart(2));
  });

  it("writes nothing once a reconnect replaced the grant, and answers with the row as it is", async () => {
    const old = await upsertPersonCalendarConnection(t.db, googleConnection(OLD_GRANT));
    const write = await behindReconnect(googleConnection(NEW_GRANT), (other) =>
      updatePersonCalendarConnectionTokens(other, {
        personId,
        connectionId: old.id,
        judged: old,
        tokens: { accessToken: "fake-minted-from-old" },
      }),
    );
    expect(write?.landed).toBe(false);
    expect(write?.row).toMatchObject(NEW_GRANT);
    expect(first(await listPersonCalendarConnectionRows(t.db, personId))).toMatchObject(NEW_GRANT);
  });

  it("serializes concurrent rotations per row — both land, last write wins, one row", async () => {
    const created = await upsertPersonCalendarConnection(t.db, googleConnection());
    const [a, b] = await Promise.all([
      updatePersonCalendarConnectionTokens(t.db, {
        personId,
        connectionId: created.id,
        judged: created,
        tokens: { accessToken: "ya29.writer-a" },
      }),
      updatePersonCalendarConnectionTokens(t.db, {
        personId,
        connectionId: created.id,
        judged: created,
        tokens: { accessToken: "ya29.writer-b" },
      }),
    ]);
    expect(a?.landed).toBe(true);
    expect(b?.landed).toBe(true);
    const rows = await listPersonCalendarConnectionRows(t.db, personId);
    expect(rows).toHaveLength(1);
    expect(["ya29.writer-a", "ya29.writer-b"]).toContain(rows[0]?.accessToken);
  });

  it("returns null and writes nothing for another person's or unknown id", async () => {
    const created = await upsertPersonCalendarConnection(t.db, googleConnection());
    expect(
      await updatePersonCalendarConnectionTokens(t.db, {
        personId: otherPersonId,
        connectionId: created.id,
        judged: created,
        tokens: { accessToken: "ya29.stolen" },
      }),
    ).toBeNull();
    expect(
      await updatePersonCalendarConnectionTokens(t.db, {
        personId,
        connectionId: "not-a-uuid",
        judged: created,
        tokens: { accessToken: "ya29.garbage" },
      }),
    ).toBeNull();
    const rows = await listPersonCalendarConnectionRows(t.db, personId);
    expect(rows[0]?.accessToken).toBe("ya29.secret-access");
  });
});

describe("markPersonCalendarConnectionInvalid", () => {
  it("stamps once and preserves the first failure's stamp", async () => {
    const created = await upsertPersonCalendarConnection(t.db, googleConnection());
    const target = { personId, connectionId: created.id, judged: created };
    const marked = await markPersonCalendarConnectionInvalid(t.db, target);
    expect(marked?.landed).toBe(true);
    expect(marked?.row.invalidAt).not.toBeNull();
    const again = await markPersonCalendarConnectionInvalid(t.db, target);
    expect(again?.landed).toBe(true);
    expect(again?.row.invalidAt).toEqual(marked?.row.invalidAt);
    expect(first(await listPersonCalendarConnections(t.db, personId)).invalid).toBe(true);
  });

  it("marks nothing once a reconnect replaced the grant", async () => {
    const old = await upsertPersonCalendarConnection(t.db, googleConnection(OLD_GRANT));
    const mark = await behindReconnect(googleConnection(NEW_GRANT), (other) =>
      markPersonCalendarConnectionInvalid(other, { personId, connectionId: old.id, judged: old }),
    );
    expect(mark?.landed).toBe(false);
    expect(mark?.row).toMatchObject(NEW_GRANT);
    expect(first(await listPersonCalendarConnections(t.db, personId)).invalid).toBe(false);
  });

  it("tells a row the provider withheld a refresh token from apart by its access token", async () => {
    const bare = { refreshToken: null };
    const old = await upsertPersonCalendarConnection(
      t.db,
      googleConnection({ ...bare, accessToken: "fake-bare-old" }),
    );
    const reconnect = googleConnection({ ...bare, accessToken: "fake-bare-new" });
    const mark = await behindReconnect(reconnect, (other) =>
      markPersonCalendarConnectionInvalid(other, { personId, connectionId: old.id, judged: old }),
    );
    expect(mark?.landed).toBe(false);
    expect(first(await listPersonCalendarConnections(t.db, personId)).invalid).toBe(false);
    const current = await markPersonCalendarConnectionInvalid(t.db, {
      personId,
      connectionId: old.id,
      judged: mark?.row ?? old,
    });
    expect(current?.landed).toBe(true);
  });

  it("returns null and never crosses persons", async () => {
    const created = await upsertPersonCalendarConnection(t.db, googleConnection());
    expect(
      await markPersonCalendarConnectionInvalid(t.db, {
        personId: otherPersonId,
        connectionId: created.id,
        judged: created,
      }),
    ).toBeNull();
    expect(first(await listPersonCalendarConnections(t.db, personId)).invalid).toBe(false);
  });
});

describe("deletePersonCalendarConnection", () => {
  it("returns the deleted row (for best-effort revoke) exactly once", async () => {
    const created = await upsertPersonCalendarConnection(t.db, googleConnection());
    const deleted = await deletePersonCalendarConnection(t.db, {
      personId,
      connectionId: created.id,
    });
    expect(deleted?.refreshToken).toBe("1//secret-refresh");
    expect(
      await deletePersonCalendarConnection(t.db, { personId, connectionId: created.id }),
    ).toBeNull();
    expect(await t.db.select().from(personCalendarConnections)).toHaveLength(0);
  });

  it("is a null no-op for another person's or garbage id, writing nothing", async () => {
    const created = await upsertPersonCalendarConnection(t.db, googleConnection());
    expect(
      await deletePersonCalendarConnection(t.db, {
        personId: otherPersonId,
        connectionId: created.id,
      }),
    ).toBeNull();
    expect(
      await deletePersonCalendarConnection(t.db, { personId, connectionId: "not-a-uuid" }),
    ).toBeNull();
    expect(await t.db.select().from(personCalendarConnections)).toHaveLength(1);
  });
});
