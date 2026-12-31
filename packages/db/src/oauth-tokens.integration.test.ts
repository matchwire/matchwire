import { behindUncommitted } from "./testing/lock-race";
import { randomUUID } from "node:crypto";
import {
  type CandidateProfile,
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  hashOAuthToken,
  listOAuthConnectionsForOrganization,
  listOAuthConnectionsForPerson,
  OAUTH_TOKEN_EXPIRED_RETENTION_MS,
  purgeExpiredOAuthTokens,
  resolveOAuthAccessToken,
  resolveStaffOAuthAccessToken,
  revokeOAuthConnectionForOrgMember,
  revokeOAuthConnectionForPerson,
} from "./oauth-tokens";
import { publishNotification } from "./notifications";
import { removeOrgMember } from "./org";
import { createPersonWebhookChannel } from "./person-webhook-channel";
import {
  createPersonWebhookEndpoint,
  updatePersonWebhookEndpoint,
} from "./person-webhook-endpoints";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClientAssertions,
  candidateAuthOauthClients,
  candidateAuthOauthConsents,
  candidateAuthOauthRefreshTokens,
  candidateAuthSessions,
  candidateAuthUsers,
  organizations,
  orgMemberships,
  personWebhookDeliveries,
  personWebhookEndpoints,
  persons,
  staffAuthOauthAccessTokens,
  staffAuthOauthClientAssertions,
  staffAuthOauthClients,
  staffAuthOauthConsents,
  staffAuthOauthRefreshTokens,
  staffAuthSessions,
  staffAuthUsers,
  threadParticipants,
  threads,
} from "./schema";
import { createTestDb, first, recordingDb, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const RESUME = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "OAuth Person" },
} as CandidateProfile;

let t: TestDb;
let orgA: string;
let orgB: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // TWO organizations with distinct createdAt, deliberately kept after the
  // anchor was deleted: a resolution that still guessed one would have had a
  // deterministic answer here (the oldest, or the latest conversation's), so
  // `undefined` under this seed is the evidence the guess is gone.
  const rows = await t.db
    .insert(organizations)
    .values([
      { name: "organization A", createdAt: new Date("2026-01-01T00:00:00Z") },
      { name: "organization B", createdAt: new Date("2026-01-02T00:00:00Z") },
    ])
    .returning();
  orgA = (rows[0] as { id: string }).id;
  orgB = (rows[1] as { id: string }).id;
});

async function seedTokenFixture(options: { expiresInMs?: number; revoked?: Date } = {}) {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: "OAuth Person", email: `oauth-${randomUUID()}@example.com`, resume: RESUME })
      .returning(),
  );
  const user = first(
    await t.db
      .insert(candidateAuthUsers)
      .values({
        personId: person.id,
        name: "OAuth Person",
        email: `oauth-user-${randomUUID()}@example.com`,
      })
      .returning(),
  );
  const client = first(
    await t.db
      .insert(candidateAuthOauthClients)
      .values({
        name: "Example MCP Client",
        clientId: `client-${randomUUID()}`,
        redirectUris: ["https://client.example/callback"],
      })
      .returning(),
  );
  const accessToken = `at-${randomUUID()}`;
  const expiresInMs = options.expiresInMs ?? 60_000;
  await t.db.insert(candidateAuthOauthAccessTokens).values({
    token: hashOAuthToken(accessToken),
    expiresAt: new Date(Date.now() + expiresInMs),
    clientId: client.clientId,
    userId: user.id,
    scopes: ["profile:read", "search:read", "offline_access"],
    revoked: options.revoked,
  });
  return { person, user, accessToken, client };
}

/** A candidate session row the token can be bound to; `expiresInMs` ≤ 0 is an expired one. */
async function seedCandidateSession(userId: string, expiresInMs = 60_000): Promise<string> {
  return first(
    await t.db
      .insert(candidateAuthSessions)
      .values({
        userId,
        token: `session-${randomUUID()}`,
        expiresAt: new Date(Date.now() + expiresInMs),
      })
      .returning({ id: candidateAuthSessions.id }),
  ).id;
}

describe("resolveOAuthAccessToken", () => {
  it("resolves a live token to the Bearer-key shape: bound person, subject token, scopes verbatim", async () => {
    const { person, accessToken, client } = await seedTokenFixture();
    const resolved = await resolveOAuthAccessToken(t.db, accessToken);
    expect(resolved).not.toBeNull();
    expect(resolved?.personId).toBe(person.id);
    // The connection's client rides along for the delivery endpoint that
    // records it; it is not an attribution, so `identity` below stays null.
    expect(resolved?.oauthClientId).toBe(client.clientId);
    expect(resolved?.subjectToken).toBe(person.subjectToken);
    // Consent grants verbatim — the OIDC scope rides along inertly.
    expect(resolved?.scopes).toEqual(["profile:read", "search:read", "offline_access"]);
    // NO organization, with two of them sitting in the install: a candidate
    // belongs to none (ADR-0070), and the resolved credential says so
    // rather than anchoring on `organizations`' oldest row.
    expect(resolved?.organizationId).toBeUndefined();
    expect(Object.hasOwn(resolved as object, "organizationId")).toBe(false);
    // No employer-side attribution either: the candidate face resolves `null`.
    expect(resolved?.identity).toBeNull();
    // This store mints only candidate-realm tokens, so the face is a literal
    // of the resolution path (ADR-0170) — never guessed from the binding.
    expect(resolved?.realm).toBe("candidate");
  });

  it("matches the HASH only: the stored column never equals the secret, and presenting the stored value resolves nothing", async () => {
    const { accessToken } = await seedTokenFixture();
    const row = first(await t.db.select().from(candidateAuthOauthAccessTokens));
    expect(row.token).not.toBe(accessToken);
    expect(row.token).toBe(hashOAuthToken(accessToken));
    // A database dump is not a credential: the hash resolves as an unknown token.
    expect(await resolveOAuthAccessToken(t.db, row.token as string)).toBeNull();
    expect(await resolveOAuthAccessToken(t.db, accessToken)).not.toBeNull();
  });

  it("reads neither `organizations` nor `threads` on the resolution path", async () => {
    const { person, accessToken } = await seedTokenFixture();
    const thread = first(
      await t.db
        .insert(threads)
        .values({ organizationId: orgB, subjectKind: "job", subjectRef: randomUUID() })
        .returning(),
    );
    await t.db.insert(threadParticipants).values({
      organizationId: orgB,
      threadId: thread.id,
      personId: person.id,
      role: "candidate",
    });
    // A logging db over the SAME pool: every statement the choke issues is
    // captured verbatim, so this pins the query SET rather than the outcome —
    // a reintroduced anchor that happened to return `undefined` would still
    // fail here.
    const { db: logged, queries } = recordingDb(t.pool);
    const resolved = await resolveOAuthAccessToken(logged, accessToken);
    expect(resolved?.personId).toBe(person.id);
    expect(queries.length).toBeGreaterThan(0);
    // Quoted AND bare identifiers: a reintroduced anchor written as raw SQL
    // would not carry drizzle's quoting.
    const touched = queries.filter((query) =>
      /\b(organizations|threads|thread_participants)\b/.test(query.replaceAll('"', "")),
    );
    expect(touched).toEqual([]);
  });

  it("unknown, expired, revoked, deleted and empty tokens are the SAME null — indistinguishable", async () => {
    const { accessToken } = await seedTokenFixture({ expiresInMs: -1000 });
    const expired = await resolveOAuthAccessToken(t.db, accessToken);
    const unknown = await resolveOAuthAccessToken(t.db, `at-${randomUUID()}`);
    const revokedFixture = await seedTokenFixture({ revoked: new Date() });
    const revoked = await resolveOAuthAccessToken(t.db, revokedFixture.accessToken);
    await t.db.delete(candidateAuthOauthAccessTokens);
    const deleted = await resolveOAuthAccessToken(t.db, accessToken);
    const empty = await resolveOAuthAccessToken(t.db, "");
    expect(expired).toBeNull();
    expect(unknown).toBeNull();
    expect(revoked).toBeNull();
    expect(deleted).toBeNull();
    expect(empty).toBeNull();
    expect(expired).toEqual(unknown);
  });

  it("the issuing session never gates the read: an expired-but-present session row keeps the token alive, a deleted one (a sign-out) does too, and only the revocation mark cuts it", async () => {
    const lapsed = await seedTokenFixture();
    const lapsedSession = await seedCandidateSession(lapsed.user.id, -1000);
    await t.db
      .update(candidateAuthOauthAccessTokens)
      .set({ sessionId: lapsedSession })
      .where(eq(candidateAuthOauthAccessTokens.userId, lapsed.user.id));
    // The staff realm's 12-hour absolute session reaches its end: the row
    // stays until the browser's next visit lazily deletes it, and a token
    // minted before goes on naming it — gating on it here would cut the
    // token off at the 12-hour mark.
    expect(await resolveOAuthAccessToken(t.db, lapsed.accessToken)).not.toBeNull();

    // The session row deleted (sign-out): the FK clears the binding, and the
    // token stays as it is — the revocation mark, not the binding, is what
    // cuts it.
    await t.db.delete(candidateAuthSessions).where(eq(candidateAuthSessions.id, lapsedSession));
    const row = first(
      await t.db
        .select()
        .from(candidateAuthOauthAccessTokens)
        .where(eq(candidateAuthOauthAccessTokens.userId, lapsed.user.id)),
    );
    expect(row.sessionId).toBeNull();
    expect(await resolveOAuthAccessToken(t.db, lapsed.accessToken)).not.toBeNull();
    await t.db
      .update(candidateAuthOauthAccessTokens)
      .set({ revoked: new Date() })
      .where(eq(candidateAuthOauthAccessTokens.userId, lapsed.user.id));
    expect(await resolveOAuthAccessToken(t.db, lapsed.accessToken)).toBeNull();
  });

  it("a disabled client's tokens resolve nothing (introspection's client gate)", async () => {
    const { accessToken, client } = await seedTokenFixture();
    await t.db
      .update(candidateAuthOauthClients)
      .set({ disabled: true })
      .where(eq(candidateAuthOauthClients.id, client.id));
    expect(await resolveOAuthAccessToken(t.db, accessToken)).toBeNull();
  });

  // Candidates can join before the first employer does.
  describe("on an install with zero organizations", () => {
    beforeEach(async () => {
      await t.db.delete(organizations);
    });

    it("resolves the candidate token normally, with no organization", async () => {
      const { person, accessToken } = await seedTokenFixture();
      expect(await t.db.select().from(organizations)).toHaveLength(0);
      const resolved = await resolveOAuthAccessToken(t.db, accessToken);
      // Non-null is the whole point: this used to be the 401.
      expect(resolved).not.toBeNull();
      expect(resolved?.personId).toBe(person.id);
      expect(resolved?.subjectToken).toBe(person.subjectToken);
      expect(resolved?.realm).toBe("candidate");
      expect(resolved?.organizationId).toBeUndefined();
    });
  });
});

async function seedStaffTokenFixture(options: { expiresInMs?: number; revoked?: Date } = {}) {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: "Staff Person", email: `staff-${randomUUID()}@example.com`, resume: RESUME })
      .returning(),
  );
  const user = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        personId: person.id,
        organizationId: orgB,
        name: "Staff Person",
        email: `staff-user-${randomUUID()}@example.com`,
      })
      .returning(),
  );
  const client = first(
    await t.db
      .insert(staffAuthOauthClients)
      .values({
        name: "Example Org MCP Client",
        clientId: `org-client-${randomUUID()}`,
        redirectUris: ["https://client.example/callback"],
      })
      .returning(),
  );
  const accessToken = `staff-at-${randomUUID()}`;
  const token = first(
    await t.db
      .insert(staffAuthOauthAccessTokens)
      .values({
        token: hashOAuthToken(accessToken),
        expiresAt: new Date(Date.now() + (options.expiresInMs ?? 60_000)),
        clientId: client.clientId,
        userId: user.id,
        scopes: ["posting:read", "search:read", "offline_access"],
        revoked: options.revoked,
      })
      .returning(),
  );
  return { person, user, accessToken, client, token };
}

describe("resolveStaffOAuthAccessToken", () => {
  it("resolves a live token WITH its organization: seat, persona, subject token, scopes verbatim", async () => {
    const { person, user, client, token, accessToken } = await seedStaffTokenFixture();
    const resolved = await resolveStaffOAuthAccessToken(t.db, accessToken);
    expect(resolved).not.toBeNull();
    // The attribution a write records (ADR-0080): the token row, its user and
    // its client, read off the same joined row — never re-derived downstream.
    expect(resolved?.identity).toEqual({
      kind: "oauth",
      credentialId: token.id,
      userId: user.id,
      clientId: client.clientId,
    });
    // The client of a staff connection lives in `identity` alone: no staff
    // connection registers a person's delivery endpoint.
    expect(Object.hasOwn(resolved as object, "oauthClientId")).toBe(false);
    // Both anchors come off the ONE staff_auth_users row: the organization
    // seat the token acts for, and the persona binding (ADR-0175).
    expect(resolved?.organizationId).toBe(orgB);
    expect(resolved?.personId).toBe(person.id);
    expect(resolved?.subjectToken).toBe(person.subjectToken);
    // Consent grants verbatim — the OIDC scope rides along inertly.
    expect(resolved?.scopes).toEqual(["posting:read", "search:read", "offline_access"]);
    // This store mints only staff-realm tokens, so the face is a literal of
    // the resolution path — the third such literal ADR-0170 reserved.
    expect(resolved?.realm).toBe("employer");
  });

  it("unknown, expired, revoked, deleted, and empty tokens are the SAME null — indistinguishable", async () => {
    const { accessToken } = await seedStaffTokenFixture({ expiresInMs: -1000 });
    const expired = await resolveStaffOAuthAccessToken(t.db, accessToken);
    const unknown = await resolveStaffOAuthAccessToken(t.db, `staff-at-${randomUUID()}`);
    const revokedFixture = await seedStaffTokenFixture({ revoked: new Date() });
    const revoked = await resolveStaffOAuthAccessToken(t.db, revokedFixture.accessToken);
    await t.db.delete(staffAuthOauthAccessTokens);
    const deleted = await resolveStaffOAuthAccessToken(t.db, accessToken);
    const empty = await resolveStaffOAuthAccessToken(t.db, "");
    expect(expired).toBeNull();
    expect(unknown).toBeNull();
    expect(revoked).toBeNull();
    expect(deleted).toBeNull();
    expect(empty).toBeNull();
    expect(expired).toEqual(unknown);
  });

  it("the stored value is the hash, and a token bound to an EXPIRED staff session still resolves (the 12-hour mark drops no connection)", async () => {
    const { user, accessToken } = await seedStaffTokenFixture();
    const row = first(await t.db.select().from(staffAuthOauthAccessTokens));
    expect(row.token).toBe(hashOAuthToken(accessToken));
    expect(await resolveStaffOAuthAccessToken(t.db, row.token as string)).toBeNull();
    const session = first(
      await t.db
        .insert(staffAuthSessions)
        .values({
          userId: user.id,
          token: `session-${randomUUID()}`,
          expiresAt: new Date(Date.now() - 1000),
        })
        .returning({ id: staffAuthSessions.id }),
    );
    await t.db.update(staffAuthOauthAccessTokens).set({ sessionId: session.id });
    expect(await resolveStaffOAuthAccessToken(t.db, accessToken)).not.toBeNull();
  });

  it("never resolves through the CANDIDATE store's seam, nor the candidate token here — store ≡ audience", async () => {
    // The bidirectional miss is the audience mechanism itself (ADR-0175 R2):
    // each entrance consults only its own store, so a token is refused at the
    // other realm's resource by belonging to the wrong table — no column, no
    // comparison, nothing to drift.
    const staff = await seedStaffTokenFixture();
    const candidate = await seedTokenFixture();
    expect(await resolveOAuthAccessToken(t.db, staff.accessToken)).toBeNull();
    expect(await resolveStaffOAuthAccessToken(t.db, candidate.accessToken)).toBeNull();
  });
});

async function seedMemberConnection(
  options: {
    organizationId?: string;
    personName?: string;
    clientName?: string | null;
    client?: { clientId: string };
    /** One ACCESS-token row per entry. */
    tokenCreatedAts?: Date[];
    /** One REFRESH-token row per entry. */
    refreshCreatedAts?: Date[];
    expired?: boolean;
    /** The rows' window, in ms from now; wins over `expired`. */
    expiresInMs?: number;
  } = {},
) {
  const organizationId = options.organizationId ?? orgB;
  const personName = options.personName ?? "Staff Person";
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: personName, email: `staff-${randomUUID()}@example.com`, resume: RESUME })
      .returning(),
  );
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  const user = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        personId: person.id,
        organizationId,
        name: personName,
        email: `staff-user-${randomUUID()}@example.com`,
      })
      .returning(),
  );
  const client =
    options.client ??
    first(
      await t.db
        .insert(staffAuthOauthClients)
        .values({
          name: options.clientName === undefined ? "Example Org MCP Client" : options.clientName,
          clientId: `org-client-${randomUUID()}`,
          redirectUris: ["https://client.example/callback"],
        })
        .returning(),
    );
  const expiresInMs = options.expiresInMs ?? (options.expired === true ? -60_000 : 60_000);
  const createdAts = options.tokenCreatedAts ?? [new Date()];
  const accessTokens: string[] = [];
  for (const createdAt of createdAts) {
    const accessToken = `staff-at-${randomUUID()}`;
    accessTokens.push(accessToken);
    await t.db.insert(staffAuthOauthAccessTokens).values({
      token: hashOAuthToken(accessToken),
      expiresAt: new Date(Date.now() + expiresInMs),
      clientId: client.clientId,
      userId: user.id,
      scopes: ["posting:read", "search:read", "offline_access"],
      createdAt,
    });
  }
  for (const createdAt of options.refreshCreatedAts ?? []) {
    await t.db.insert(staffAuthOauthRefreshTokens).values({
      token: hashOAuthToken(`staff-rt-${randomUUID()}`),
      expiresAt: new Date(Date.now() + expiresInMs),
      clientId: client.clientId,
      userId: user.id,
      scopes: ["posting:read", "search:read", "offline_access"],
      createdAt,
    });
  }
  await t.db.insert(staffAuthOauthConsents).values({
    clientId: client.clientId,
    userId: user.id,
    scopes: ["posting:read", "search:read", "offline_access"],
  });
  return { person, user, client, accessTokens };
}

const tokenRows = async () => await t.db.select().from(staffAuthOauthAccessTokens);
const refreshRows = async () => await t.db.select().from(staffAuthOauthRefreshTokens);
const consentRows = async () => await t.db.select().from(staffAuthOauthConsents);

describe("listOAuthConnectionsForOrganization", () => {
  it("returns org-scoped rows — client, live grants, date and person — and nothing else", async () => {
    const { person, client } = await seedMemberConnection({ personName: "Ao Hoshino" });
    // A neighbor organization's connection must never appear in this list.
    await seedMemberConnection({ organizationId: orgA, personName: "External Person" });
    const rows = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      personId: person.id,
      personName: "Ao Hoshino",
      clientId: client.clientId,
      clientName: "Example Org MCP Client",
      connectedAt: expect.any(Date),
      disabled: false,
      scopes: ["offline_access", "posting:read", "search:read"],
    });
    const wire = JSON.stringify(rows).toLowerCase();
    expect(wire).not.toContain("staff-at-");
    expect(wire).not.toContain("staff-rt-");
  });

  it("a client registered without a name lists as clientName null", async () => {
    await seedMemberConnection({ clientName: null });
    const rows = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.clientName).toBeNull();
  });

  it("token rows accumulated across refreshes fold into ONE row with the OLDEST created_at", async () => {
    const older = new Date("2026-06-01T00:00:00Z");
    const newer = new Date("2026-07-01T00:00:00Z");
    await seedMemberConnection({ tokenCreatedAts: [newer, older], refreshCreatedAts: [newer] });
    await t.db
      .update(staffAuthOauthRefreshTokens)
      .set({ scopes: ["posting:write", "offline_access"] });
    const rows = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.connectedAt).toEqual(older);
    expect(rows[0]?.scopes).toEqual([
      "offline_access",
      "posting:read",
      "posting:write",
      "search:read",
    ]);
  });

  it("filter.personId narrows to that member's own rows", async () => {
    const mine = await seedMemberConnection({ personName: "Self" });
    await seedMemberConnection({ personName: "Colleague" });
    const all = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    expect(all).toHaveLength(2);
    const own = await listOAuthConnectionsForOrganization(
      t.db,
      { organizationId: orgB },
      { personId: mine.person.id },
    );
    expect(own).toHaveLength(1);
    expect(own[0]?.personId).toBe(mine.person.id);
  });

  it("fully-expired residue does not appear (LIVE = an unrevoked access OR refresh token inside its window)", async () => {
    await seedMemberConnection({ expired: true, refreshCreatedAts: [new Date()] });
    expect(await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB })).toEqual([]);
  });

  it("a connection whose access token lapsed but whose refresh token lives still lists (the OR arm), dated by the refresh row", async () => {
    const refreshCreatedAt = new Date("2026-05-01T00:00:00Z");
    await seedMemberConnection({ tokenCreatedAts: [], refreshCreatedAts: [refreshCreatedAt] });
    const rows = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.connectedAt).toEqual(refreshCreatedAt);
  });

  it("a revoked token inside its window is not live", async () => {
    await seedMemberConnection({ tokenCreatedAts: [], refreshCreatedAts: [new Date()] });
    await t.db.update(staffAuthOauthRefreshTokens).set({ revoked: new Date() });
    expect(await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB })).toEqual([]);
  });
});

describe("revokeOAuthConnectionForOrgMember", () => {
  it("stamps `revoked` on EVERY access and refresh token row and deletes the consent; the rows remain and the resolver answers null from the next request", async () => {
    const { person, client, accessTokens } = await seedMemberConnection({
      tokenCreatedAts: [new Date(), new Date()],
      refreshCreatedAts: [new Date()],
    });
    const before = new Date();
    await revokeOAuthConnectionForOrgMember(
      t.db,
      { organizationId: orgB },
      { personId: person.id, clientId: client.clientId },
    );
    const tokens = await tokenRows();
    const refreshes = await refreshRows();
    expect(tokens).toHaveLength(2);
    expect(refreshes).toHaveLength(1);
    for (const row of [...tokens, ...refreshes]) {
      expect(row.revoked).toBeInstanceOf(Date);
      expect((row.revoked as Date).getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    }
    expect(await consentRows()).toHaveLength(0);
    for (const accessToken of accessTokens) {
      expect(await resolveStaffOAuthAccessToken(t.db, accessToken)).toBeNull();
    }
    expect(await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB })).toEqual([]);
  });

  it("a second revoke leaves the first stamp's instant unchanged (the first revocation is the audit fact)", async () => {
    const { person, client } = await seedMemberConnection({ refreshCreatedAts: [new Date()] });
    const input = { personId: person.id, clientId: client.clientId };
    await revokeOAuthConnectionForOrgMember(t.db, { organizationId: orgB }, input);
    const stamped = (await tokenRows()).map((row) => row.revoked?.getTime());
    const stampedRefresh = (await refreshRows()).map((row) => row.revoked?.getTime());
    await new Promise((resolve) => setTimeout(resolve, 5));
    await revokeOAuthConnectionForOrgMember(t.db, { organizationId: orgB }, input);
    expect((await tokenRows()).map((row) => row.revoked?.getTime())).toEqual(stamped);
    expect((await refreshRows()).map((row) => row.revoked?.getTime())).toEqual(stampedRefresh);
  });

  it("another member's connection to the SAME client survives, unstamped", async () => {
    const revoked = await seedMemberConnection();
    const kept = await seedMemberConnection({ client: revoked.client, personName: "Colleague" });
    await revokeOAuthConnectionForOrgMember(
      t.db,
      { organizationId: orgB },
      { personId: revoked.person.id, clientId: revoked.client.clientId },
    );
    expect(await resolveStaffOAuthAccessToken(t.db, kept.accessTokens[0] as string)).not.toBeNull();
    const rows = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.personId).toBe(kept.person.id);
    const keptRows = (await tokenRows()).filter((row) => row.userId === kept.user.id);
    expect(keptRows).toHaveLength(1);
    expect(keptRows[0]?.revoked).toBeNull();
  });

  it("cross-organization, unknown clientId, and unknown personId are the SAME silent no-op", async () => {
    const { person, client } = await seedMemberConnection({ refreshCreatedAts: [new Date()] });
    // The neighbor organization cannot reach into orgB's connections.
    await revokeOAuthConnectionForOrgMember(
      t.db,
      { organizationId: orgA },
      { personId: person.id, clientId: client.clientId },
    );
    await revokeOAuthConnectionForOrgMember(
      t.db,
      { organizationId: orgB },
      { personId: person.id, clientId: `org-client-${randomUUID()}` },
    );
    await revokeOAuthConnectionForOrgMember(
      t.db,
      { organizationId: orgB },
      { personId: randomUUID(), clientId: client.clientId },
    );
    expect((await tokenRows()).map((row) => row.revoked)).toEqual([null]);
    expect((await refreshRows()).map((row) => row.revoked)).toEqual([null]);
    expect(await consentRows()).toHaveLength(1);
  });

  it("the stamped rows survive the purge inside the grace and leave past it, counted (AC3)", async () => {
    // Windows far longer than the grace, so what the purge deletes past the
    // cutoff it deletes for the STAMP, not for a closed window.
    const { person, client } = await seedMemberConnection({
      tokenCreatedAts: [new Date()],
      refreshCreatedAts: [new Date()],
      expiresInMs: 30 * 24 * 60 * 60 * 1000,
    });
    await revokeOAuthConnectionForOrgMember(
      t.db,
      { organizationId: orgB },
      { personId: person.id, clientId: client.clientId },
    );
    const inside = new Date(Date.now() + OAUTH_TOKEN_EXPIRED_RETENTION_MS - 60_000);
    expect(await purgeExpiredOAuthTokens(t.db, { now: inside })).toMatchObject({
      staffTokensDeleted: 0,
    });
    expect(await tokenRows()).toHaveLength(1);
    expect(await refreshRows()).toHaveLength(1);
    const past = new Date(Date.now() + OAUTH_TOKEN_EXPIRED_RETENTION_MS + 60_000);
    expect(await purgeExpiredOAuthTokens(t.db, { now: past })).toMatchObject({
      staffTokensDeleted: 1,
    });
    expect(await tokenRows()).toHaveLength(0);
    expect(await refreshRows()).toHaveLength(0);
  });
});

describe("revokeOAuthConnectionForPerson", () => {
  it("stamps exactly that (person × client) connection's rows and deletes its consent; another client and an unknown one stay untouched", async () => {
    const { person, user, accessToken, client } = await seedTokenFixture();
    await t.db.insert(candidateAuthOauthRefreshTokens).values({
      token: hashOAuthToken(`rt-${randomUUID()}`),
      expiresAt: new Date(Date.now() + 120_000),
      clientId: client.clientId,
      userId: user.id,
      scopes: ["profile:read", "offline_access"],
    });
    await t.db.insert(candidateAuthOauthConsents).values({
      clientId: client.clientId,
      userId: user.id,
      scopes: ["profile:read", "offline_access"],
    });
    const other = await seedTokenFixture();

    // Unknown client: a silent no-op — nothing resolves differently.
    await revokeOAuthConnectionForPerson(t.db, person.id, `client-${randomUUID()}`);
    expect(await resolveOAuthAccessToken(t.db, accessToken)).not.toBeNull();

    await revokeOAuthConnectionForPerson(t.db, person.id, client.clientId);
    expect(await resolveOAuthAccessToken(t.db, accessToken)).toBeNull();
    expect(await resolveOAuthAccessToken(t.db, other.accessToken)).not.toBeNull();
    // The rows stay, stamped; the other client's row stays unstamped.
    const tokens = await t.db.select().from(candidateAuthOauthAccessTokens);
    expect(tokens).toHaveLength(2);
    expect(tokens.find((row) => row.clientId === client.clientId)?.revoked).toBeInstanceOf(Date);
    expect(tokens.find((row) => row.clientId === other.client.clientId)?.revoked).toBeNull();
    const refreshes = await t.db.select().from(candidateAuthOauthRefreshTokens);
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]?.revoked).toBeInstanceOf(Date);
    expect(await t.db.select().from(candidateAuthOauthConsents)).toHaveLength(0);
    expect(await listOAuthConnectionsForPerson(t.db, person.id)).toEqual([]);
  });

  it("a second revoke keeps the first stamp; the purge sweeps the stamped rows only past the grace (AC2/AC3)", async () => {
    // Windows far longer than the grace: the deletion past the cutoff is the
    // stamp's doing, not a closed window's.
    const month = 30 * 24 * 60 * 60 * 1000;
    const { person, user, client } = await seedTokenFixture({ expiresInMs: month });
    await t.db.insert(candidateAuthOauthRefreshTokens).values({
      token: hashOAuthToken(`rt-${randomUUID()}`),
      expiresAt: new Date(Date.now() + month),
      clientId: client.clientId,
      userId: user.id,
      scopes: ["profile:read", "offline_access"],
    });
    await revokeOAuthConnectionForPerson(t.db, person.id, client.clientId);
    const stamp = first(await t.db.select().from(candidateAuthOauthAccessTokens)).revoked;
    expect(stamp).toBeInstanceOf(Date);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await revokeOAuthConnectionForPerson(t.db, person.id, client.clientId);
    expect(first(await t.db.select().from(candidateAuthOauthAccessTokens)).revoked).toEqual(stamp);

    const inside = new Date(Date.now() + OAUTH_TOKEN_EXPIRED_RETENTION_MS - 60_000);
    expect(await purgeExpiredOAuthTokens(t.db, { now: inside })).toMatchObject({
      candidateTokensDeleted: 0,
    });
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toHaveLength(1);
    expect(await t.db.select().from(candidateAuthOauthRefreshTokens)).toHaveLength(1);
    const past = new Date(Date.now() + OAUTH_TOKEN_EXPIRED_RETENTION_MS + 60_000);
    expect(await purgeExpiredOAuthTokens(t.db, { now: past })).toMatchObject({
      candidateTokensDeleted: 1,
    });
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).toHaveLength(0);
    expect(await t.db.select().from(candidateAuthOauthRefreshTokens)).toHaveLength(0);
  });
});

describe("revokeOAuthConnectionForPerson and the delivery endpoints the client registered", () => {
  async function grant(personId: string, clientId: string) {
    const user = first(
      await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.personId, personId)),
    );
    const token = first(
      await t.db
        .insert(candidateAuthOauthAccessTokens)
        .values({
          token: hashOAuthToken(randomUUID()),
          clientId,
          userId: user.id,
          expiresAt: new Date(Date.now() + 60_000),
          scopes: ["notification:write"],
        })
        .returning(),
    );
    return token.id;
  }

  const endpointFor = async (personId: string, registeredClientId: string | null) =>
    (
      await createPersonWebhookEndpoint(t.db, personId, {
        url: `https://hooks.example.com/${randomUUID()}`,
        registeredClientId,
        oauthAccessTokenId:
          registeredClientId === null ? null : await grant(personId, registeredClientId),
      })
    ).endpoint.id;
  const endpointIds = async () =>
    (await t.db.select({ id: personWebhookEndpoints.id }).from(personWebhookEndpoints))
      .map((row) => row.id)
      .sort();
  const attemptEndpointIds = async () =>
    (
      await t.db
        .select({ endpointId: personWebhookDeliveries.endpointId })
        .from(personWebhookDeliveries)
    )
      .map((row) => row.endpointId)
      .sort();
  const publishTo = async (recipientToken: string) => {
    const event: NotificationEvent = {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "candidate",
      kind: "interview_schedule_updated",
      organizationId: orgA,
      recipientToken,
      subject: { kind: "candidacy", ref: randomUUID() },
      occurredAt: new Date(),
    };
    return await publishNotification(t.db, event, [createPersonWebhookChannel(() => t.db)]);
  };
  const queuedDeliveries = async () =>
    (
      await t.db.execute(
        sql`SELECT 1 FROM graphile_worker.jobs
            WHERE task_identifier = 'notifications:deliver_person_webhook'`,
      )
    ).rows.length;

  beforeEach(async () => {
    // truncateAll covers app tables only; the queue is counted per test.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function registration() {
    const { person, user, accessToken, client } = await seedTokenFixture();
    const resolved = await resolveOAuthAccessToken(t.db, accessToken);
    if (!resolved?.oauthClientId || !resolved.oauthAccessTokenId) throw new Error("missing grant");
    const input = {
      url: "https://hooks.example.com/connection",
      registeredClientId: resolved.oauthClientId,
      oauthAccessTokenId: resolved.oauthAccessTokenId,
    };
    return { person, user, client, input };
  }

  it("requires the original live token of this client and person even after reconnection", async () => {
    const { person, client, input } = await registration();
    const other = await seedTokenFixture();
    const refuse = async (
      owner: string,
      request: Parameters<typeof createPersonWebhookEndpoint>[2],
    ) => {
      await expect(createPersonWebhookEndpoint(t.db, owner, request)).rejects.toMatchObject({
        reason: "connection_inactive",
      });
    };
    await refuse(other.person.id, input);
    await refuse(person.id, { ...input, registeredClientId: other.client.clientId });
    await refuse(person.id, { ...input, oauthAccessTokenId: null });
    await refuse(person.id, { ...input, registeredClientId: null });
    await refuse(person.id, { ...input, oauthAccessTokenId: randomUUID() });
    await revokeOAuthConnectionForPerson(t.db, person.id, client.clientId);
    const fresh = { ...input, oauthAccessTokenId: await grant(person.id, client.clientId) };
    await refuse(person.id, input);
    expect(await endpointIds()).toEqual([]);
    const { endpoint } = await createPersonWebhookEndpoint(t.db, person.id, fresh);
    expect(await endpointIds()).toEqual([endpoint.id]);
  });

  it("checks expiry and the app's current status when it registers the endpoint", async () => {
    const { person, client, input } = await registration();
    await t.db
      .update(candidateAuthOauthAccessTokens)
      .set({ expiresAt: sql`clock_timestamp()` })
      .where(eq(candidateAuthOauthAccessTokens.id, input.oauthAccessTokenId));
    await expect(createPersonWebhookEndpoint(t.db, person.id, input)).rejects.toMatchObject({
      reason: "connection_inactive",
    });
    const fresh = { ...input, oauthAccessTokenId: await grant(person.id, client.clientId) };
    await t.db
      .update(candidateAuthOauthClients)
      .set({ disabled: true })
      .where(eq(candidateAuthOauthClients.clientId, client.clientId));
    await expect(createPersonWebhookEndpoint(t.db, person.id, fresh)).rejects.toMatchObject({
      reason: "connection_inactive",
    });
    expect(await endpointIds()).toEqual([]);
  });

  it("deletes the endpoint even after the account and its tokens are gone", async () => {
    const { person, client, user, input } = await registration();
    await createPersonWebhookEndpoint(t.db, person.id, input);
    await t.db.delete(candidateAuthUsers).where(eq(candidateAuthUsers.id, user.id));
    expect(await revokeOAuthConnectionForPerson(t.db, person.id, client.clientId)).toEqual({
      endpointsDeleted: 1,
    });
    expect(await endpointIds()).toEqual([]);
  });

  it("revocation goes first and registration refuses without queuing a delivery", async () => {
    const { person, client, input } = await registration();
    const { held, outcome } = await behindUncommitted(
      t,
      (tx) => revokeOAuthConnectionForPerson(tx, person.id, client.clientId),
      (db) => createPersonWebhookEndpoint(db, person.id, input),
    );
    expect(held.endpointsDeleted).toBe(0);
    expect(outcome.error).toMatchObject({ reason: "connection_inactive" });
    expect(await endpointIds()).toEqual([]);
    await publishTo(person.subjectToken);
    expect(await attemptEndpointIds()).toEqual([]);
    expect(await queuedDeliveries()).toBe(0);
  });

  it("registration goes first and revocation deletes its newly committed endpoint", async () => {
    const { person, client, input } = await registration();
    const { held, outcome } = await behindUncommitted(
      t,
      (tx) => createPersonWebhookEndpoint(tx, person.id, input),
      (db) => revokeOAuthConnectionForPerson(db, person.id, client.clientId),
    );
    expect(held.endpoint.registeredClientId).toBe(client.clientId);
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toEqual({ endpointsDeleted: 1 });
    expect(await endpointIds()).toEqual([]);
  });

  it("deletes this client's endpoints of this person with their attempt rows, counts them, and leaves every other endpoint", async () => {
    const { person, client } = await seedTokenFixture();
    const other = await seedTokenFixture();
    const receiving = await endpointFor(person.id, client.clientId);
    const paused = await endpointFor(person.id, client.clientId);
    await updatePersonWebhookEndpoint(t.db, person.id, {
      endpointId: paused,
      patch: { active: false },
    });
    const kept = [
      // Another person's endpoint of the same client.
      await endpointFor(other.person.id, client.clientId),
      // This person's endpoint of another client.
      await endpointFor(person.id, other.client.clientId),
      // This person's endpoint with no recorded client.
      await endpointFor(person.id, null),
    ].sort();
    await publishTo(person.subjectToken);
    await publishTo(other.person.subjectToken);
    // The paused endpoint gets no attempt row; every active one has one.
    expect(await attemptEndpointIds()).toEqual([receiving, ...kept].sort());
    // The queue count below reads real jobs: one per attempt row.
    expect(await queuedDeliveries()).toBe(kept.length + 1);

    // An unknown client and somebody else's connection delete nothing.
    expect(await revokeOAuthConnectionForPerson(t.db, person.id, `client-${randomUUID()}`)).toEqual(
      { endpointsDeleted: 0 },
    );
    expect(await revokeOAuthConnectionForPerson(t.db, randomUUID(), client.clientId)).toEqual({
      endpointsDeleted: 0,
    });
    expect(await endpointIds()).toHaveLength(5);

    expect(await revokeOAuthConnectionForPerson(t.db, person.id, client.clientId)).toEqual({
      endpointsDeleted: 2,
    });
    expect(await endpointIds()).toEqual(kept);
    expect(await attemptEndpointIds()).toEqual(kept);
    expect(await revokeOAuthConnectionForPerson(t.db, person.id, client.clientId)).toEqual({
      endpointsDeleted: 0,
    });
    expect(await endpointIds()).toEqual(kept);
  });

  it("a notification published after the revocation writes no attempt row and queues no delivery", async () => {
    const { person, accessToken, client } = await seedTokenFixture();
    const resolved = await resolveOAuthAccessToken(t.db, accessToken);
    await createPersonWebhookEndpoint(t.db, person.id, {
      url: "https://hooks.example.com/registered-through-the-connection",
      registeredClientId: resolved?.oauthClientId,
      oauthAccessTokenId: resolved?.oauthAccessTokenId,
    });
    await revokeOAuthConnectionForPerson(t.db, person.id, client.clientId);

    await publishTo(person.subjectToken);
    expect(await attemptEndpointIds()).toEqual([]);
    expect(await queuedDeliveries()).toBe(0);
  });

  it("a failing endpoint delete rolls the revocation back: the token still resolves and the consent stays", async () => {
    const { person, user, accessToken, client } = await seedTokenFixture();
    await t.db.insert(candidateAuthOauthConsents).values({
      clientId: client.clientId,
      userId: user.id,
      scopes: ["profile:read"],
    });
    const endpoint = await endpointFor(person.id, client.clientId);
    await t.db.execute(sql`CREATE FUNCTION fixture_refuse_endpoint_delete() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture refuses the endpoint delete'; END $$`);
    await t.db.execute(sql`CREATE TRIGGER fixture_refuse_endpoint_delete BEFORE DELETE
      ON person_webhook_endpoints FOR EACH ROW EXECUTE FUNCTION fixture_refuse_endpoint_delete()`);
    try {
      await expect(
        revokeOAuthConnectionForPerson(t.db, person.id, client.clientId),
      ).rejects.toThrow();
    } finally {
      await t.db.execute(
        sql`DROP TRIGGER fixture_refuse_endpoint_delete ON person_webhook_endpoints`,
      );
      await t.db.execute(sql`DROP FUNCTION fixture_refuse_endpoint_delete()`);
    }
    expect(await resolveOAuthAccessToken(t.db, accessToken)).not.toBeNull();
    expect(first(await t.db.select().from(candidateAuthOauthAccessTokens)).revoked).toBeNull();
    expect(await t.db.select().from(candidateAuthOauthConsents)).toHaveLength(1);
    expect(await endpointIds()).toEqual([endpoint]);
  });
});

describe("listOAuthConnectionsForPerson", () => {
  it("unites separate live grants and ignores revoked permissions on the same client", async () => {
    const { person, user, client } = await seedTokenFixture();
    for (const revoked of [null, new Date()]) {
      await t.db.insert(candidateAuthOauthRefreshTokens).values({
        token: hashOAuthToken(randomUUID()),
        clientId: client.clientId,
        userId: user.id,
        revoked,
        expiresAt: new Date(Date.now() + 120000),
        scopes: ["offline_access", revoked ? "material:write" : "intent:write"],
      });
    }
    expect((await listOAuthConnectionsForPerson(t.db, person.id)).map((row) => row.scopes)).toEqual(
      [["intent:write", "offline_access", "profile:read", "search:read"]],
    );
  });

  it("counts a refresh-only connection live, dated by the refresh row", async () => {
    const { person, user, client } = await seedTokenFixture({ expiresInMs: -1000 });
    expect(await listOAuthConnectionsForPerson(t.db, person.id)).toEqual([]);
    const refreshCreatedAt = new Date("2026-05-01T00:00:00Z");
    await t.db.insert(candidateAuthOauthRefreshTokens).values({
      token: hashOAuthToken(`rt-${randomUUID()}`),
      expiresAt: new Date(Date.now() + 120_000),
      clientId: client.clientId,
      userId: user.id,
      scopes: ["profile:read", "offline_access"],
      createdAt: refreshCreatedAt,
    });
    const rows = await listOAuthConnectionsForPerson(t.db, person.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      clientId: client.clientId,
      clientName: "Example MCP Client",
      connectedAt: refreshCreatedAt,
      disabled: false,
      scopes: ["offline_access", "profile:read"],
    });
  });
});

// EE owns deprovisioning. Exercise the cascade directly.
describe("revocation cascade — the core offboarding chokes", () => {
  it("removeOrgMember: the member's rows leave the list and tokens/consents hit zero", async () => {
    const { person } = await seedMemberConnection({ refreshCreatedAts: [new Date()] });
    expect(await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB })).toHaveLength(
      1,
    );
    await removeOrgMember(t.db, { organizationId: orgB }, { personId: person.id });
    expect(await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB })).toEqual([]);
    expect(await tokenRows()).toHaveLength(0);
    expect(await refreshRows()).toHaveLength(0);
    expect(await consentRows()).toHaveLength(0);
  });
});

describe("purgeExpiredOAuthTokens", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;

  /** A candidate-realm seat with NO token rows: person + auth user + client. */
  async function seedCandidateSeat() {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Purge Person",
          email: `purge-${randomUUID()}@example.com`,
          resume: RESUME,
        })
        .returning(),
    );
    const user = first(
      await t.db
        .insert(candidateAuthUsers)
        .values({
          personId: person.id,
          name: "Purge Person",
          email: `purge-user-${randomUUID()}@example.com`,
        })
        .returning(),
    );
    const client = first(
      await t.db
        .insert(candidateAuthOauthClients)
        .values({
          name: "Purge MCP Client",
          clientId: `purge-client-${randomUUID()}`,
          redirectUris: ["https://client.example/callback"],
        })
        .returning(),
    );
    return { person, user, client };
  }

  interface Row {
    /** Offset of `expires_at` from `now`, in ms. */
    expiresMs: number;
    /** Offset of `revoked` from `now`, in ms; absent = unrevoked. */
    revokedMs?: number;
    createdMs?: number;
  }
  /** Closed 8 days ago — past the grace; the purge target. */
  const pastGraceMs = -8 * DAY_MS;
  const RESIDUE: Row = { expiresMs: pastGraceMs };
  const OPEN: Row = { expiresMs: HOUR_MS };
  const GRACE_INSIDE: Row = { expiresMs: -6 * DAY_MS };

  type Seat = { user: { id: string }; client: { clientId: string } };

  function timestamps(now: Date, row: Row) {
    return {
      expiresAt: new Date(now.getTime() + row.expiresMs),
      revoked: row.revokedMs === undefined ? undefined : new Date(now.getTime() + row.revokedMs),
      ...(row.createdMs === undefined
        ? {}
        : { createdAt: new Date(now.getTime() + row.createdMs) }),
    };
  }

  async function insertCandidateToken(now: Date, seat: Seat, row: Row, refreshId?: string) {
    const accessToken = `purge-at-${randomUUID()}`;
    await t.db.insert(candidateAuthOauthAccessTokens).values({
      token: hashOAuthToken(accessToken),
      clientId: seat.client.clientId,
      userId: seat.user.id,
      scopes: ["profile:read", "search:read", "offline_access"],
      refreshId,
      ...timestamps(now, row),
    });
    return accessToken;
  }

  async function insertCandidateRefresh(now: Date, seat: Seat, row: Row): Promise<string> {
    return first(
      await t.db
        .insert(candidateAuthOauthRefreshTokens)
        .values({
          token: hashOAuthToken(`purge-rt-${randomUUID()}`),
          clientId: seat.client.clientId,
          userId: seat.user.id,
          scopes: ["profile:read", "search:read", "offline_access"],
          ...timestamps(now, row),
        })
        .returning({ id: candidateAuthOauthRefreshTokens.id }),
    ).id;
  }

  async function insertStaffToken(now: Date, seat: Seat, row: Row) {
    const accessToken = `purge-staff-at-${randomUUID()}`;
    await t.db.insert(staffAuthOauthAccessTokens).values({
      token: hashOAuthToken(accessToken),
      clientId: seat.client.clientId,
      userId: seat.user.id,
      scopes: ["posting:read", "search:read", "offline_access"],
      ...timestamps(now, row),
    });
    return accessToken;
  }

  async function insertStaffRefresh(now: Date, seat: Seat, row: Row): Promise<string> {
    return first(
      await t.db
        .insert(staffAuthOauthRefreshTokens)
        .values({
          token: hashOAuthToken(`purge-staff-rt-${randomUUID()}`),
          clientId: seat.client.clientId,
          userId: seat.user.id,
          scopes: ["posting:read", "search:read", "offline_access"],
          ...timestamps(now, row),
        })
        .returning({ id: staffAuthOauthRefreshTokens.id }),
    ).id;
  }

  const candidateTokenRows = async () => await t.db.select().from(candidateAuthOauthAccessTokens);
  const candidateRefreshRows = async () =>
    await t.db.select().from(candidateAuthOauthRefreshTokens);
  const candidateConsentRows = async () => await t.db.select().from(candidateAuthOauthConsents);
  const staffSeat = () => seedMemberConnection({ tokenCreatedAts: [] });

  it("AC1: a window closed past the 7-day grace → deleted in BOTH realms, access and refresh alike, counted per realm", async () => {
    const now = new Date();
    const candidate = await seedCandidateSeat();
    await insertCandidateToken(now, candidate, RESIDUE);
    await insertCandidateToken(now, candidate, RESIDUE);
    await insertCandidateRefresh(now, candidate, RESIDUE);
    const staff = await staffSeat();
    await insertStaffToken(now, staff, RESIDUE);
    await insertStaffRefresh(now, staff, RESIDUE);

    const result = await purgeExpiredOAuthTokens(t.db, { now });
    expect(result.candidateTokensDeleted).toBe(2);
    expect(result.staffTokensDeleted).toBe(1);
    expect(await candidateTokenRows()).toEqual([]);
    expect(await candidateRefreshRows()).toEqual([]);
    expect(await tokenRows()).toEqual([]);
    expect(await refreshRows()).toEqual([]);
  });

  it("AC1b: a revoked row leaves past the grace too (a rotated refresh token is a revoked one), and an access token chained to a purged refresh token leaves with it", async () => {
    const now = new Date();
    const candidate = await seedCandidateSeat();
    const rotatedAway = await insertCandidateRefresh(now, candidate, {
      expiresMs: 20 * DAY_MS,
      revokedMs: pastGraceMs,
    });
    // The access token the rotated refresh token minted: long expired, but
    // inside the grace on its own — the cascade takes it, not the predicate.
    const chained = await insertCandidateToken(now, candidate, GRACE_INSIDE, rotatedAway);
    const revokedRecently = await insertCandidateToken(now, candidate, {
      expiresMs: HOUR_MS,
      revokedMs: -HOUR_MS,
    });
    const staff = await staffSeat();
    await insertStaffToken(now, staff, { expiresMs: HOUR_MS, revokedMs: pastGraceMs });

    const result = await purgeExpiredOAuthTokens(t.db, { now });
    // The chained row went by cascade, not by the statement: counted 0 here.
    expect(result.candidateTokensDeleted).toBe(0);
    expect(result.staffTokensDeleted).toBe(1);
    expect(await candidateRefreshRows()).toEqual([]);
    const survivors = (await candidateTokenRows()).map((row) => row.token);
    expect(survivors).toEqual([hashOAuthToken(revokedRecently)]);
    expect(survivors).not.toContain(hashOAuthToken(chained));
    expect(await tokenRows()).toEqual([]);
  });

  it("AC2: an open window survives — access or refresh — in both realms", async () => {
    const now = new Date();
    const candidate = await seedCandidateSeat();
    const candidateOpen = await insertCandidateToken(now, candidate, OPEN);
    const candidateRefreshOpen = await insertCandidateRefresh(now, candidate, OPEN);
    const staff = await staffSeat();
    const staffOpen = await insertStaffToken(now, staff, OPEN);
    const staffRefreshOpen = await insertStaffRefresh(now, staff, OPEN);

    const result = await purgeExpiredOAuthTokens(t.db, { now });
    expect(result.candidateTokensDeleted).toBe(0);
    expect(result.staffTokensDeleted).toBe(0);
    expect((await candidateTokenRows()).map((row) => row.token)).toEqual([
      hashOAuthToken(candidateOpen),
    ]);
    expect((await candidateRefreshRows()).map((row) => row.id)).toEqual([candidateRefreshOpen]);
    expect((await tokenRows()).map((row) => row.token)).toEqual([hashOAuthToken(staffOpen)]);
    expect((await refreshRows()).map((row) => row.id)).toEqual([staffRefreshOpen]);
  });

  it("AC3: a window closed INSIDE the grace survives; the boundary is strict (a row AT the cutoff stays)", async () => {
    const now = new Date();
    const candidate = await seedCandidateSeat();
    await insertCandidateToken(now, candidate, GRACE_INSIDE);
    const cutoffMs = -OAUTH_TOKEN_EXPIRED_RETENTION_MS;
    const candidateAtCutoff = await insertCandidateToken(now, candidate, { expiresMs: cutoffMs });
    const justPast = await insertCandidateToken(now, candidate, { expiresMs: cutoffMs - 1000 });
    const refreshAtCutoff = await insertCandidateRefresh(now, candidate, { expiresMs: cutoffMs });
    await insertCandidateRefresh(now, candidate, { expiresMs: cutoffMs - 1000 });
    const staff = await staffSeat();
    await insertStaffToken(now, staff, GRACE_INSIDE);
    const staffAtCutoff = await insertStaffToken(now, staff, { expiresMs: cutoffMs });

    const result = await purgeExpiredOAuthTokens(t.db, { now });
    expect(result.candidateTokensDeleted).toBe(1);
    expect(result.staffTokensDeleted).toBe(0);
    const survivors = (await candidateTokenRows()).map((row) => row.token);
    expect(survivors).toHaveLength(2);
    expect(survivors).toContain(hashOAuthToken(candidateAtCutoff));
    expect(survivors).not.toContain(hashOAuthToken(justPast));
    expect((await candidateRefreshRows()).map((row) => row.id)).toEqual([refreshAtCutoff]);
    const staffSurvivors = (await tokenRows()).map((row) => row.token);
    expect(staffSurvivors).toHaveLength(2);
    expect(staffSurvivors).toContain(hashOAuthToken(staffAtCutoff));
  });

  it("a used client assertion leaves once it expired more than 7 days ago, in both realms, counted per realm", async () => {
    const now = new Date();
    const cutoffMs = -OAUTH_TOKEN_EXPIRED_RETENTION_MS;
    const row = (id: string, expiresMs: number) => ({
      id,
      expiresAt: new Date(now.getTime() + expiresMs),
    });
    const kept = [
      row("at-the-cutoff", cutoffMs),
      row("expired-an-hour-ago", -HOUR_MS),
      row("still-valid", 5 * 60 * 1000),
    ];
    await t.db
      .insert(candidateAuthOauthClientAssertions)
      .values([row("c-old", pastGraceMs), row("c-just-past", cutoffMs - 1000), ...kept]);
    await t.db
      .insert(staffAuthOauthClientAssertions)
      .values([row("s-just-past", cutoffMs - 1000), ...kept]);

    const result = await purgeExpiredOAuthTokens(t.db, { now });
    expect(result.candidateAssertionsDeleted).toBe(2);
    expect(result.staffAssertionsDeleted).toBe(1);
    const keptIds = kept.map(({ id }) => id).sort();
    const candidateIds = await t.db
      .select({ id: candidateAuthOauthClientAssertions.id })
      .from(candidateAuthOauthClientAssertions);
    const staffIds = await t.db
      .select({ id: staffAuthOauthClientAssertions.id })
      .from(staffAuthOauthClientAssertions);
    expect(candidateIds.map(({ id }) => id).sort()).toEqual(keptIds);
    expect(staffIds.map(({ id }) => id).sort()).toEqual(keptIds);
  });

  it("AC4: three consent rows for one (client, user) fold to the newest by created_at; a created_at tie keeps the larger id", async () => {
    const now = new Date();
    const candidate = await seedCandidateSeat();
    const consent = (createdAt: Date) => ({
      clientId: candidate.client.clientId,
      userId: candidate.user.id,
      scopes: ["profile:read"],
      createdAt,
    });
    const newest = new Date(now.getTime() - HOUR_MS);
    await t.db
      .insert(candidateAuthOauthConsents)
      .values([
        consent(new Date(now.getTime() - 3 * DAY_MS)),
        consent(newest),
        consent(new Date(now.getTime() - 2 * DAY_MS)),
      ]);
    // Staff realm: seedMemberConnection wrote one consent row at real time;
    // two more at the SAME instant exercise the id tiebreak.
    const staff = await staffSeat();
    const tie = new Date(now.getTime() + HOUR_MS);
    const tied = await t.db
      .insert(staffAuthOauthConsents)
      .values([
        {
          clientId: staff.client.clientId,
          userId: staff.user.id,
          scopes: ["posting:read"],
          createdAt: tie,
        },
        {
          clientId: staff.client.clientId,
          userId: staff.user.id,
          scopes: ["posting:read"],
          createdAt: tie,
        },
      ])
      .returning({ id: staffAuthOauthConsents.id });
    const largerId = tied.map((row) => row.id).sort()[1];

    const result = await purgeExpiredOAuthTokens(t.db, { now });
    expect(result.candidateConsentsDeleted).toBe(2);
    expect(result.staffConsentsDeleted).toBe(2);
    const candidateSurvivors = await candidateConsentRows();
    expect(candidateSurvivors).toHaveLength(1);
    expect(candidateSurvivors[0]?.createdAt).toEqual(newest);
    const staffSurvivors = await consentRows();
    expect(staffSurvivors).toHaveLength(1);
    expect(staffSurvivors[0]?.id).toBe(largerId);
  });

  it("AC5: another pair's consent row, and the SOLE consent of a pair with no token rows left, both survive", async () => {
    const now = new Date();
    const a = await seedCandidateSeat();
    const b = await seedCandidateSeat();
    // Pair A: two rows → one survives. Pair B (no tokens at all): its only
    // row is the connection's "consented" fact and stays.
    await t.db.insert(candidateAuthOauthConsents).values([
      {
        clientId: a.client.clientId,
        userId: a.user.id,
        scopes: ["profile:read"],
        createdAt: new Date(now.getTime() - 2 * DAY_MS),
      },
      {
        clientId: a.client.clientId,
        userId: a.user.id,
        scopes: ["profile:read"],
        createdAt: new Date(now.getTime() - DAY_MS),
      },
      {
        clientId: b.client.clientId,
        userId: b.user.id,
        scopes: ["profile:read"],
        createdAt: new Date(now.getTime() - 30 * DAY_MS),
      },
    ]);
    // Same user, a DIFFERENT client: a different pair, untouched.
    await t.db.insert(candidateAuthOauthConsents).values({
      clientId: b.client.clientId,
      userId: a.user.id,
      scopes: ["profile:read"],
      createdAt: new Date(now.getTime() - 30 * DAY_MS),
    });
    // Staff: the seed's single consent row with no tokens stays.
    await staffSeat();

    const result = await purgeExpiredOAuthTokens(t.db, { now });
    expect(result.candidateConsentsDeleted).toBe(1);
    expect(result.staffConsentsDeleted).toBe(0);
    const survivors = await candidateConsentRows();
    expect(survivors).toHaveLength(3);
    expect(survivors.map((row) => [row.clientId, row.userId]).sort()).toEqual(
      [
        [a.client.clientId, a.user.id],
        [b.client.clientId, b.user.id],
        [b.client.clientId, a.user.id],
      ].sort(),
    );
    expect(await consentRows()).toHaveLength(1);
  });

  it("AC6: the connection lists (person and organization) answer the SAME before and after the purge", async () => {
    const now = new Date();
    // Residue, a live refresh row and a live access row on ONE client; the
    // residue is deliberately NOT the oldest row here — AC6b pins the case
    // where it is (and shows `connectedAt` still does not move, because the
    // lists aggregate over LIVE rows only).
    const candidate = await seedCandidateSeat();
    await insertCandidateToken(now, candidate, { ...OPEN, createdMs: -30 * DAY_MS });
    await insertCandidateRefresh(now, candidate, { ...OPEN, createdMs: -20 * DAY_MS });
    await insertCandidateToken(now, candidate, { ...RESIDUE, createdMs: -10 * DAY_MS });
    const oldestCreatedMs = 30 * DAY_MS;
    const staff = await seedMemberConnection({
      tokenCreatedAts: [new Date(now.getTime() - oldestCreatedMs)],
    });
    await insertStaffRefresh(now, staff, { ...OPEN, createdMs: -20 * DAY_MS });
    await insertStaffToken(now, staff, { ...RESIDUE, createdMs: -10 * DAY_MS });

    const personBefore = await listOAuthConnectionsForPerson(t.db, candidate.person.id);
    const orgBefore = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    expect(personBefore).toHaveLength(1);
    expect(personBefore[0]?.connectedAt).toEqual(new Date(now.getTime() - oldestCreatedMs));
    expect(orgBefore).toHaveLength(1);

    const result = await purgeExpiredOAuthTokens(t.db, { now });
    expect(result.candidateTokensDeleted).toBe(1);
    expect(result.staffTokensDeleted).toBe(1);

    expect(await listOAuthConnectionsForPerson(t.db, candidate.person.id)).toEqual(personBefore);
    expect(await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB })).toEqual(
      orgBefore,
    );
  });

  it("AC6b: even when the residue WAS the oldest row, connectedAt does not move — the lists never counted it (row count and client unchanged)", async () => {
    const now = new Date();
    const candidate = await seedCandidateSeat();
    await insertCandidateToken(now, candidate, { ...RESIDUE, createdMs: -30 * DAY_MS });
    await insertCandidateToken(now, candidate, { ...OPEN, createdMs: -10 * DAY_MS });
    const survivingCreatedMs = 10 * DAY_MS;
    const staff = await seedMemberConnection({
      tokenCreatedAts: [new Date(now.getTime() - survivingCreatedMs)],
    });
    await insertStaffToken(now, staff, { ...RESIDUE, createdMs: -30 * DAY_MS });

    const personBefore = await listOAuthConnectionsForPerson(t.db, candidate.person.id);
    const orgBefore = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    // The residue is LIVE-excluded already, so the list never showed its created_at: the "before"
    // connectedAt is the surviving row's, and the "after" is the same row's.
    expect(personBefore[0]?.connectedAt).toEqual(new Date(now.getTime() - survivingCreatedMs));
    expect(orgBefore[0]?.connectedAt).toEqual(new Date(now.getTime() - survivingCreatedMs));

    await purgeExpiredOAuthTokens(t.db, { now });
    const personAfter = await listOAuthConnectionsForPerson(t.db, candidate.person.id);
    const orgAfter = await listOAuthConnectionsForOrganization(t.db, { organizationId: orgB });
    expect(personAfter).toEqual(personBefore);
    expect(orgAfter).toEqual(orgBefore);
    expect(personAfter).toHaveLength(1);
    expect(personAfter[0]?.clientId).toBe(candidate.client.clientId);
    expect(personAfter[0]?.connectedAt).toEqual(new Date(now.getTime() - survivingCreatedMs));
  });

  it("AC7: token resolution answers the SAME before and after — the open window resolves, residue and closed windows are null", async () => {
    const now = new Date();
    const candidate = await seedCandidateSeat();
    const live = await insertCandidateToken(now, candidate, OPEN);
    const residue = await insertCandidateToken(now, candidate, RESIDUE);
    const closed = await insertCandidateToken(now, candidate, GRACE_INSIDE);
    const staff = await staffSeat();
    const staffLive = await insertStaffToken(now, staff, OPEN);
    const staffResidue = await insertStaffToken(now, staff, RESIDUE);
    const staffClosed = await insertStaffToken(now, staff, GRACE_INSIDE);

    const before = {
      live: await resolveOAuthAccessToken(t.db, live),
      residue: await resolveOAuthAccessToken(t.db, residue),
      closed: await resolveOAuthAccessToken(t.db, closed),
      staffLive: await resolveStaffOAuthAccessToken(t.db, staffLive),
      staffResidue: await resolveStaffOAuthAccessToken(t.db, staffResidue),
      staffClosed: await resolveStaffOAuthAccessToken(t.db, staffClosed),
    };
    expect(before.live?.personId).toBe(candidate.person.id);
    expect(before.staffLive?.organizationId).toBe(orgB);
    expect(before.residue).toBeNull();
    expect(before.closed).toBeNull();
    expect(before.staffResidue).toBeNull();
    expect(before.staffClosed).toBeNull();

    await purgeExpiredOAuthTokens(t.db, { now });

    expect({
      live: await resolveOAuthAccessToken(t.db, live),
      residue: await resolveOAuthAccessToken(t.db, residue),
      closed: await resolveOAuthAccessToken(t.db, closed),
      staffLive: await resolveStaffOAuthAccessToken(t.db, staffLive),
      staffResidue: await resolveStaffOAuthAccessToken(t.db, staffResidue),
      staffClosed: await resolveStaffOAuthAccessToken(t.db, staffClosed),
    }).toEqual(before);
  });

  it("AC8: a second run at the same `now` deletes nothing and leaves the row counts unchanged (idempotent)", async () => {
    const now = new Date();
    const candidate = await seedCandidateSeat();
    await insertCandidateToken(now, candidate, RESIDUE);
    await insertCandidateToken(now, candidate, OPEN);
    await insertCandidateRefresh(now, candidate, RESIDUE);
    await insertCandidateRefresh(now, candidate, OPEN);
    await t.db.insert(candidateAuthOauthConsents).values([
      {
        clientId: candidate.client.clientId,
        userId: candidate.user.id,
        scopes: ["profile:read"],
        createdAt: new Date(now.getTime() - 2 * DAY_MS),
      },
      {
        clientId: candidate.client.clientId,
        userId: candidate.user.id,
        scopes: ["profile:read"],
        createdAt: new Date(now.getTime() - DAY_MS),
      },
    ]);
    const staff = await staffSeat();
    await insertStaffToken(now, staff, RESIDUE);

    expect(await purgeExpiredOAuthTokens(t.db, { now })).toEqual({
      candidateTokensDeleted: 1,
      staffTokensDeleted: 1,
      candidateConsentsDeleted: 1,
      staffConsentsDeleted: 0,
      candidateAssertionsDeleted: 0,
      staffAssertionsDeleted: 0,
    });
    const counts = async () => ({
      candidateTokens: (await candidateTokenRows()).length,
      candidateRefresh: (await candidateRefreshRows()).length,
      staffTokens: (await tokenRows()).length,
      candidateConsents: (await candidateConsentRows()).length,
      staffConsents: (await consentRows()).length,
    });
    const afterFirst = await counts();
    expect(afterFirst).toEqual({
      candidateTokens: 1,
      candidateRefresh: 1,
      staffTokens: 0,
      candidateConsents: 1,
      staffConsents: 1,
    });
    expect(await purgeExpiredOAuthTokens(t.db, { now })).toEqual({
      candidateTokensDeleted: 0,
      staffTokensDeleted: 0,
      candidateConsentsDeleted: 0,
      staffConsentsDeleted: 0,
      candidateAssertionsDeleted: 0,
      staffAssertionsDeleted: 0,
    });
    expect(await counts()).toEqual(afterFirst);
  });
});
