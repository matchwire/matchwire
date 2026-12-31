import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { erasePerson } from "./delete-person";
import { leaveOrganization } from "./org";
import {
  connectOrgSource,
  deleteOrgSourceConnection,
  getOrgSourceConnection,
  listOrgSourceConnections,
  listOrgSourceConnectionsAtErasure,
  markOrgSourceConnectionInvalid,
  type NewOrgSourceConnection,
  updateOrgSourceConnectionTokens,
  upsertOrgSourceConnection,
} from "./organization-source-connections";
import { isUniqueViolation } from "./pg-errors";
import { upsertPersonCalendarConnection } from "./person-calendar-connections";
import {
  candidateAuthUsers,
  organizationSourceConnections,
  organizations,
  orgMemberships,
  persons,
  staffAuthUsers,
} from "./schema";
import {
  createTestDb,
  first,
  type TestDatabase,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { waitForLockWaiters } from "./testing/lock-waiters";

const ORG_PROVIDER_UNIQUE = "organization_source_connections_org_provider_unique";

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

function driveConnection(overrides: Partial<NewOrgSourceConnection> = {}): NewOrgSourceConnection {
  return {
    provider: "google_drive",
    accessToken: "ya29.secret-access",
    refreshToken: "1//secret-refresh",
    accessTokenExpiresAt: new Date("2026-08-02T12:00:00Z"),
    scope: "https://www.googleapis.com/auth/drive.readonly",
    accountLabel: "recruiting@example.com",
    ...overrides,
  };
}

const OLD_GRANT = { accessToken: "fake-old-access", refreshToken: "fake-old-refresh" };
const NEW_GRANT = { accessToken: "fake-new-access", refreshToken: "fake-new-refresh" };

/**
 * Land a reconnect while `write` waits on the row lock: the reconnect holds
 * the row inside an open transaction, the writer is counted as one lock
 * waiter, and only then does the reconnect commit. The writer is another
 * party: it writes, and is counted, on the harness's second pool.
 */
async function behindReconnect<T>(
  reconnect: NewOrgSourceConnection,
  write: (other: TestDatabase) => Promise<T>,
): Promise<T> {
  let pending: Promise<T> | undefined;
  await t.db.transaction(async (tx) => {
    await upsertOrgSourceConnection(tx, context(), reconnect);
    pending = write(t.other);
    pending.catch(() => undefined);
    await waitForLockWaiters(t.other, 1);
  });
  if (pending === undefined) throw new Error("the writer never started");
  return await pending;
}

describe("upsertOrgSourceConnection", () => {
  it("creates one row per (org, provider) and replaces it on reconnect, clearing invalid_at", async () => {
    const created = await upsertOrgSourceConnection(t.db, context(), driveConnection());
    expect(created.provider).toBe("google_drive");
    expect(created.accountLabel).toBe("recruiting@example.com");

    await markOrgSourceConnectionInvalid(t.db, context(), "google_drive", created);
    const reconnected = await upsertOrgSourceConnection(
      t.db,
      context(),
      driveConnection({ accessToken: "ya29.rotated", accountLabel: "hiring@example.com" }),
    );
    expect(reconnected.id).toBe(created.id);
    expect(reconnected.accessToken).toBe("ya29.rotated");
    expect(reconnected.accountLabel).toBe("hiring@example.com");
    expect(reconnected.invalidAt).toBeNull();
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(1);
  });

  it("keeps providers independent and the UNIQUE enforced at the table", async () => {
    await upsertOrgSourceConnection(t.db, context(), driveConnection());
    await upsertOrgSourceConnection(
      t.db,
      context(),
      driveConnection({
        provider: "notion",
        refreshToken: null,
        accountLabel: "Recruiting workspace",
      }),
    );
    expect(await listOrgSourceConnections(t.db, context())).toHaveLength(2);

    const replay = await t.db
      .insert(organizationSourceConnections)
      .values({
        organizationId,
        provider: "google_drive",
        accessToken: "dup",
        accountLabel: "dup@example.com",
      })
      .catch((error: unknown) => error);
    expect(isUniqueViolation(replay, ORG_PROVIDER_UNIQUE)).toBe(true);
  });

  it("refuses an unknown provider before any write", async () => {
    await expect(
      upsertOrgSourceConnection(
        t.db,
        context(),
        driveConnection({ provider: "dropbox" as NewOrgSourceConnection["provider"] }),
      ),
    ).rejects.toThrow();
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(0);
  });
});

describe("reads", () => {
  it("get returns the full row for the owning org and null across orgs", async () => {
    await upsertOrgSourceConnection(t.db, context(), driveConnection());
    const row = await getOrgSourceConnection(t.db, context(), "google_drive");
    expect(row?.accessToken).toBe("ya29.secret-access");
    expect(await getOrgSourceConnection(t.db, otherContext(), "google_drive")).toBeNull();
    expect(await getOrgSourceConnection(t.db, context(), "notion")).toBeNull();
  });

  it("list projects the token-free view", async () => {
    await upsertOrgSourceConnection(t.db, context(), driveConnection());
    const views = await listOrgSourceConnections(t.db, context());
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      provider: "google_drive",
      accountLabel: "recruiting@example.com",
      invalid: false,
    });
    const serialized = JSON.stringify(views);
    expect(serialized).not.toContain("secret-access");
    expect(serialized).not.toContain("secret-refresh");
    expect(serialized.toLowerCase()).not.toContain("token");

    expect(await listOrgSourceConnections(t.db, otherContext())).toHaveLength(0);
  });
});

describe("updateOrgSourceConnectionTokens", () => {
  it("rotates the access token under FOR UPDATE, keeping omitted fields", async () => {
    const created = await upsertOrgSourceConnection(t.db, context(), driveConnection());
    const write = await updateOrgSourceConnectionTokens(t.db, context(), "google_drive", created, {
      accessToken: "ya29.fresh",
      accessTokenExpiresAt: new Date("2026-08-02T13:00:00Z"),
    });
    expect(write?.landed).toBe(true);
    expect(write?.row.accessToken).toBe("ya29.fresh");
    expect(write?.row.refreshToken).toBe("1//secret-refresh");
    expect(write?.row.accessTokenExpiresAt).toEqual(new Date("2026-08-02T13:00:00Z"));
  });

  it("writes nothing once a reconnect replaced the grant, and answers with the row as it is", async () => {
    const old = await upsertOrgSourceConnection(t.db, context(), driveConnection(OLD_GRANT));
    const write = await behindReconnect(driveConnection(NEW_GRANT), (other) =>
      updateOrgSourceConnectionTokens(other, context(), "google_drive", old, {
        accessToken: "fake-minted-from-old",
      }),
    );
    expect(write?.landed).toBe(false);
    expect(write?.row).toMatchObject(NEW_GRANT);
    expect(await getOrgSourceConnection(t.db, context(), "google_drive")).toMatchObject(NEW_GRANT);
  });

  it("returns null and writes nothing without a connection or across orgs", async () => {
    expect(
      await updateOrgSourceConnectionTokens(t.db, context(), "google_drive", OLD_GRANT, {
        accessToken: "ya29.fresh",
      }),
    ).toBeNull();

    const created = await upsertOrgSourceConnection(t.db, context(), driveConnection());
    expect(
      await updateOrgSourceConnectionTokens(t.db, otherContext(), "google_drive", created, {
        accessToken: "ya29.stolen",
      }),
    ).toBeNull();
    const row = await getOrgSourceConnection(t.db, context(), "google_drive");
    expect(row?.accessToken).toBe("ya29.secret-access");
  });
});

describe("markOrgSourceConnectionInvalid", () => {
  it("stamps once and preserves the first failure's stamp", async () => {
    const created = await upsertOrgSourceConnection(t.db, context(), driveConnection());
    const marked = await markOrgSourceConnectionInvalid(t.db, context(), "google_drive", created);
    expect(marked?.landed).toBe(true);
    expect(marked?.row.invalidAt).not.toBeNull();
    const again = await markOrgSourceConnectionInvalid(t.db, context(), "google_drive", created);
    expect(again?.landed).toBe(true);
    expect(again?.row.invalidAt).toEqual(marked?.row.invalidAt);
    expect((await listOrgSourceConnections(t.db, context()))[0]?.invalid).toBe(true);
  });

  it("marks nothing once a reconnect replaced the grant", async () => {
    const old = await upsertOrgSourceConnection(t.db, context(), driveConnection(OLD_GRANT));
    const mark = await behindReconnect(driveConnection(NEW_GRANT), (other) =>
      markOrgSourceConnectionInvalid(other, context(), "google_drive", old),
    );
    expect(mark?.landed).toBe(false);
    expect(mark?.row).toMatchObject(NEW_GRANT);
    expect((await getOrgSourceConnection(t.db, context(), "google_drive"))?.invalidAt).toBeNull();
  });

  it("tells a row without a refresh token (Notion) apart by its access token", async () => {
    const notion = { provider: "notion", refreshToken: null, accessTokenExpiresAt: null } as const;
    const old = await upsertOrgSourceConnection(
      t.db,
      context(),
      driveConnection({ ...notion, accessToken: "fake-notion-old" }),
    );
    const reconnect = driveConnection({ ...notion, accessToken: "fake-notion-new" });
    const mark = await behindReconnect(reconnect, (other) =>
      markOrgSourceConnectionInvalid(other, context(), "notion", old),
    );
    expect(mark?.landed).toBe(false);
    expect((await getOrgSourceConnection(t.db, context(), "notion"))?.invalidAt).toBeNull();
    // A writer that judged a grant with a refresh token never matches this row.
    expect(
      (
        await markOrgSourceConnectionInvalid(t.db, context(), "notion", {
          ...old,
          refreshToken: "fake-other",
        })
      )?.landed,
    ).toBe(false);
    const current = await markOrgSourceConnectionInvalid(
      t.db,
      context(),
      "notion",
      mark?.row ?? old,
    );
    expect(current?.landed).toBe(true);
    expect(current?.row.invalidAt).not.toBeNull();
  });

  it("returns null without a connection and never crosses orgs", async () => {
    expect(await markOrgSourceConnectionInvalid(t.db, context(), "notion", OLD_GRANT)).toBeNull();
    const created = await upsertOrgSourceConnection(t.db, context(), driveConnection());
    expect(
      await markOrgSourceConnectionInvalid(t.db, otherContext(), "google_drive", created),
    ).toBeNull();
    expect((await getOrgSourceConnection(t.db, context(), "google_drive"))?.invalidAt).toBeNull();
  });
});

describe("deleteOrgSourceConnection", () => {
  it("returns the deleted row (for best-effort revoke) exactly once", async () => {
    await upsertOrgSourceConnection(t.db, context(), driveConnection());
    const deleted = await deleteOrgSourceConnection(t.db, context(), "google_drive");
    expect(deleted?.refreshToken).toBe("1//secret-refresh");
    expect(await deleteOrgSourceConnection(t.db, context(), "google_drive")).toBeNull();
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(0);
  });

  it("writes nothing across orgs", async () => {
    await upsertOrgSourceConnection(t.db, context(), driveConnection());
    expect(await deleteOrgSourceConnection(t.db, otherContext(), "google_drive")).toBeNull();
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(1);
  });
});

async function seedStaff(
  seat: { role: "admin" | "member" | "evaluator"; verified?: boolean } = { role: "member" },
) {
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Staff Member",
        email: "typed@example.com",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Staff Member" } },
      })
      .returning(),
  );
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: person.id, role: seat.role });
  await t.db.insert(staffAuthUsers).values({
    organizationId,
    personId: person.id,
    name: "Staff Member",
    email: "staff@example.com",
    emailVerified: seat.verified ?? true,
  });
  return person;
}

const erase = (db: TestDatabase, personId: string) =>
  erasePerson(db, personId, { deleteStoredObjects: async () => {} });

describe("connectOrgSource", () => {
  it("saves for a person who exists and stores nothing for one who was erased", async () => {
    const { id } = await seedStaff();
    const saved = await connectOrgSource(t.db, context(), id, driveConnection());
    expect(saved?.accountLabel).toBe("recruiting@example.com");
    await erase(t.db, id);
    expect(await connectOrgSource(t.db, otherContext(), id, driveConnection())).toBeNull();
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(1);
  });

  it("a save that meets a running erasure waits for it and stores nothing", async () => {
    const { id } = await seedStaff();
    let save: ReturnType<typeof connectOrgSource> | undefined;
    await t.db.transaction(async (tx) => {
      await erasePerson(tx, id, { deleteStoredObjects: async () => {} });
      save = connectOrgSource(t.other, context(), id, driveConnection());
      save.catch(() => undefined);
      await waitForLockWaiters(t.other, 1);
    });
    expect(await save).toBeNull();
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(0);
  });

  it("an erasure that meets an unfinished save waits for it and deletes the row it wrote", async () => {
    const { id } = await seedStaff();
    let erasure: Promise<void> | undefined;
    await t.db.transaction(async (tx) => {
      await connectOrgSource(
        tx,
        context(),
        id,
        driveConnection({ accountLabel: "staff@example.com" }),
      );
      erasure = erase(t.other, id);
      erasure.catch(() => undefined);
      await waitForLockWaiters(t.other, 1);
    });
    await erasure;
    expect(await t.db.select().from(persons)).toHaveLength(0);
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(0);
  });
});

describe("a person's erasure and departure", () => {
  const connect = (scope: { organizationId: string }, over: Partial<NewOrgSourceConnection>) =>
    upsertOrgSourceConnection(t.db, scope, driveConnection(over));

  const signInAsCandidate = (personId: string, email: string) =>
    t.db
      .insert(candidateAuthUsers)
      .values({ name: "Staff Member", personId, email, emailVerified: true });

  const connectCalendar = (personId: string, accountEmail: string) =>
    upsertPersonCalendarConnection(t.db, {
      personId,
      provider: "google_calendar",
      externalAccountId: "sub",
      accountEmail,
      accessToken: "fake-access",
    });

  /** Run the erasure and check that it deleted what the list said, and nothing else. */
  async function listThenErase(personId: string) {
    const all = await t.db.select().from(organizationSourceConnections);
    const listed = await listOrgSourceConnectionsAtErasure(t.db, personId);
    await erase(t.db, personId);
    const left = await t.db.select().from(organizationSourceConnections);
    const key = (row: { organizationId: string; provider: string }) =>
      `${row.organizationId}:${row.provider}`;
    const leftKeys = new Set(left.map(key));
    expect(listed.ending.map(key).sort()).toEqual(
      all
        .map(key)
        .filter((row) => !leftKeys.has(row))
        .sort(),
    );
    for (const row of listed.staying) expect(leftKeys).toContain(key(row));
    return listed;
  }

  it("lists what the erasure ends, of any organization, apart from what stays in the person's own", async () => {
    const { id } = await seedStaff();
    await signInAsCandidate(id, "candidate@example.com");
    await connect(otherContext(), { accountLabel: "Candidate@Example.com" });
    await connect(context(), { accountLabel: "shared@example.com" });
    await connect(context(), { provider: "notion", accountLabel: "staff@example.com" });
    const listed = await listThenErase(id);
    expect(listed).toEqual({
      ending: [
        {
          organizationId: otherOrganizationId,
          organizationName: "organization B",
          provider: "google_drive",
          accountLabel: "Candidate@Example.com",
        },
      ],
      staying: [
        {
          organizationId,
          organizationName: "organization A",
          provider: "google_drive",
          accountLabel: "shared@example.com",
        },
        {
          organizationId,
          organizationName: "organization A",
          provider: "notion",
          accountLabel: "staff@example.com",
        },
      ],
    });
  });

  it("ends the connection of a calendar's address only where the person has a staff login", async () => {
    const { id } = await seedStaff();
    await connectCalendar(id, "calendar@example.com");
    await connect(context(), { accountLabel: "Calendar@example.com" });
    await connect(otherContext(), { accountLabel: "calendar@example.com" });
    const listed = await listThenErase(id);
    expect(listed.ending.map((row) => row.organizationId)).toEqual([organizationId]);
    expect(listed.staying).toEqual([]);
  });

  it("ends the connection of a staff sign-in address in that login's organization, whatever the case", async () => {
    const { id } = await seedStaff();
    await connect(context(), { accountLabel: "Staff@Example.com" });
    expect((await listThenErase(id)).ending).toHaveLength(1);
  });

  it("a staff sign-in of another organization ends nothing and names nothing", async () => {
    const { id } = await seedStaff();
    await connect(otherContext(), { accountLabel: "staff@example.com" });
    expect(await listThenErase(id)).toEqual({ ending: [], staying: [] });
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(1);
  });

  it("an organization that the person left keeps its connection, and the list does not name it", async () => {
    const { id } = await seedStaff();
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: id, role: "member" });
    await t.db.insert(staffAuthUsers).values({
      organizationId: otherOrganizationId,
      personId: id,
      name: "Staff Member",
      email: "second@example.com",
      emailVerified: true,
    });
    await connectCalendar(id, "calendar@example.com");
    await connect(otherContext(), { accountLabel: "calendar@example.com" });
    await leaveOrganization(t.db, otherContext(), { personId: id });
    expect(await listThenErase(id)).toEqual({ ending: [], staying: [] });
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(1);
  });

  it("a seat without a staff sign-in ends nothing and names nothing", async () => {
    const { id } = await seedStaff();
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: id, role: "member" });
    await connectCalendar(id, "calendar@example.com");
    await connect(otherContext(), { accountLabel: "calendar@example.com" });
    await connect(otherContext(), { provider: "notion", accountLabel: "Workspace" });
    expect(await listThenErase(id)).toEqual({ ending: [], staying: [] });
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(2);
  });

  it("ends nothing on an address that only persons.email or an unverified sign-in holds", async () => {
    const { id } = await seedStaff({ role: "member", verified: false });
    await connect(context(), { accountLabel: "staff@example.com" });
    await connect(otherContext(), { accountLabel: "typed@example.com" });
    const listed = await listThenErase(id);
    expect(listed.ending).toEqual([]);
    expect(listed.staying.map((row) => row.accountLabel)).toEqual(["staff@example.com"]);
  });

  it("lists only the ending kind for an evaluator, who cannot see connections", async () => {
    const { id } = await seedStaff({ role: "evaluator" });
    await connect(context(), { provider: "notion", accountLabel: "Workspace" });
    await connect(context(), { accountLabel: "staff@example.com" });
    const listed = await listThenErase(id);
    expect(listed.ending).toHaveLength(1);
    expect(listed.staying).toEqual([]);
  });

  it("keeps the connection of a member who leaves, also one of their own account", async () => {
    const { id } = await seedStaff();
    await connect(context(), { accountLabel: "staff@example.com" });
    await leaveOrganization(t.db, context(), { personId: id });
    expect((await getOrgSourceConnection(t.db, context(), "google_drive"))?.accessToken).toBe(
      "ya29.secret-access",
    );
  });
});

describe("connector kinds in the import-source contract", () => {
  it("registers connector rows with a non-empty ref and refuses empty refs", async () => {
    const { createOrgImportSources } = await import("./organization-import-sources");
    const rows = await createOrgImportSources(t.db, context(), {
      jobId: null,
      sources: [{ kind: "google_drive_file", ref: "drive-file-id", label: "Job posting.docx" }],
    });
    expect(rows[0]?.kind).toBe("google_drive_file");
    expect(rows[0]?.content).toBeNull();

    await expect(
      createOrgImportSources(t.db, context(), {
        jobId: null,
        sources: [{ kind: "notion_page", ref: "", label: "No reference" }],
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      createOrgImportSources(t.db, context(), {
        jobId: null,
        sources: [{ kind: "notion_page", ref: "page-id", label: "With body", content: "x" }],
      }),
    ).rejects.toThrow(RangeError);
  });
});
