import { randomUUID } from "node:crypto";
import { bearerKeyExtensionSlot, editionMetadataSlot } from "@matchwire/edition";
import {
  loadInlineEdition,
  type OneBearerKeyExtension,
  oneBearerKeyExtension,
} from "@matchwire/edition/testing";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  JobExternalPublicationAuthorityError as Refused,
  type JobExternalPublicationReference as Reference,
  type JobExternalPublicationAuthorityContext as AuthorityContext,
  withJobExternalPublicationAuthority as authorize,
} from "./job-external-publication-authority";
import { hashOAuthToken, revokeOAuthConnectionForOrgMember } from "./oauth-tokens";
import { removeOrgMember } from "./org";
import {
  organizations,
  orgMemberships,
  staffAuthOauthAccessTokens as tokens,
  staffAuthOauthClients as clients,
  staffAuthUsers as users,
} from "./schema";
import { createTestDb, first, truncateAll, type TestDb } from "./testing/harness";
import { observe, pair, until } from "./testing/lock-race";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import { type Transaction, withTransaction } from "./transaction";

let t: TestDb;
let fixture: Awaited<ReturnType<typeof seed>>;
const kinds = ["ui", "api", "oauth"] as const;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await restoreCommunityEdition();
  await t?.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  fixture = await seed();
  keys = await bootKeys();
});

let keys: OneBearerKeyExtension;
/**
 * Boots the module. By default it answers for the fixture's key as the EE
 * store would for a `posting:write` key bound to the member.
 */
async function bootKeys(
  answer: (question: {
    credentialId: string;
    organizationId: string;
    personId: string;
  }) => { viewerPersonId: string | null } | null = ({ credentialId, organizationId, personId }) =>
    credentialId === fixture.key.id &&
    organizationId === fixture.org.id &&
    personId === fixture.person.id
      ? { viewerPersonId: fixture.person.id }
      : null,
): Promise<OneBearerKeyExtension> {
  const extension = oneBearerKeyExtension(() => null, answer);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(bearerKeyExtensionSlot, extension);
  });
  return extension;
}

async function seed() {
  const org = { id: randomUUID() },
    other = { id: randomUUID() };
  const person = { id: randomUUID(), subjectToken: randomUUID() },
    admin = { id: randomUUID() };
  const seat = { id: randomUUID() },
    user = { id: randomUUID() };
  const client = { id: randomUUID(), clientId: randomUUID() };
  const token = { id: randomUUID() },
    key = { id: randomUUID() };
  await t.db.execute(
    sql`INSERT INTO organizations (id, name) VALUES (${org.id}, 'authority'), (${other.id}, 'effect')`,
  );
  await t.db.execute(sql`INSERT INTO persons (id, subject_token, name, resume) VALUES
    (${person.id}, ${person.subjectToken}, 'staff', '{"schemaVersion":"2.0.0","basics":{"name":"staff"}}'),
    (${admin.id}, ${randomUUID()}, 'admin', '{"schemaVersion":"2.0.0","basics":{"name":"admin"}}')`);
  await t.db.execute(sql`INSERT INTO org_memberships (id, organization_id, person_id, role) VALUES
    (${seat.id}, ${org.id}, ${person.id}, 'member'), (${randomUUID()}, ${org.id}, ${admin.id}, 'admin')`);
  await t.db.execute(sql`INSERT INTO staff_auth_users (id, organization_id, person_id, name, email) VALUES
    (${user.id}, ${org.id}, ${person.id}, 'staff', 'staff@example.com')`);
  await t.db.execute(sql`INSERT INTO staff_auth_oauth_clients (id, client_id, client_secret, redirect_uris) VALUES
    (${client.id}, ${client.clientId}, 'fixture-secret', ARRAY['https://example.com/cb'])`);
  await t.db.execute(sql`INSERT INTO staff_auth_oauth_access_tokens
    (id, user_id, client_id, token, expires_at, scopes) VALUES
    (${token.id}, ${user.id}, ${client.clientId}, ${hashOAuthToken("fixture-access")},
      clock_timestamp() + interval '1 hour', ARRAY['openid', '', 'posting:write', 'offline_access'])`);
  return { org, other, person, admin, seat, user, client, token, key };
}
function ref(kind: Reference["kind"]): Reference {
  const common = { organizationId: fixture.org.id, personId: fixture.person.id };
  if (kind === "ui") return { ...common, kind, userId: fixture.user.id };
  if (kind === "api") return { ...common, kind, credentialId: fixture.key.id };
  return {
    ...common,
    kind,
    userId: fixture.user.id,
    credentialId: fixture.token.id,
    clientId: fixture.client.clientId,
  };
}
const capture = (r: Reference) =>
  authorize(t.db, r, async ({ viewer, attribution }) => ({ viewer, attribution }));
const effect = (tx: Transaction) =>
  tx.update(organizations).set({ name: "written" }).where(eq(organizations.id, fixture.other.id));
async function effectName() {
  return first(
    (
      await t.db.execute<{ name: string }>(
        sql`SELECT name FROM organizations WHERE id = ${fixture.other.id}`,
      )
    ).rows,
  ).name;
}
async function unchanged() {
  expect(await effectName()).toBe("effect");
}

async function refuse(reference: Reference) {
  const callback = vi.fn(async ({ tx }: { tx: Transaction }) => {
    await effect(tx);
  });
  await expect(authorize(t.db, reference, callback)).rejects.toMatchObject({
    name: "JobExternalPublicationAuthorityError",
    reason: "authority_refused",
  });
  expect(callback).not.toHaveBeenCalled();
  await unchanged();
}

it.each(["member", "admin"] as const)(
  "A1: %s has identical authority and exact nonsecret attribution",
  async (role) => {
    await t.db.update(orgMemberships).set({ role }).where(eq(orgMemberships.id, fixture.seat.id));
    for (const kind of kinds) {
      const attribution = {
        kind,
        subjectToken: fixture.person.subjectToken,
        ...(kind === "ui"
          ? {}
          : { credentialId: kind === "api" ? fixture.key.id : fixture.token.id }),
        ...(kind === "oauth" ? { clientId: fixture.client.clientId } : {}),
      };
      expect(await capture(ref(kind))).toEqual({
        viewer: { side: "staff", personId: fixture.person.id },
        attribution,
      });
    }
    const saved = await capture(ref("oauth"));
    await revokeOAuthConnectionForOrgMember(
      t.db,
      { organizationId: fixture.org.id },
      { personId: fixture.person.id, clientId: fixture.client.clientId },
    );
    await t.db.delete(clients).where(eq(clients.id, fixture.client.id));
    expect(saved.attribution).toEqual({
      kind: "oauth",
      subjectToken: fixture.person.subjectToken,
      credentialId: fixture.token.id,
      clientId: fixture.client.clientId,
    });
    await refuse(ref("oauth"));
  },
);

it.each(kinds)("A2: %s rejects malformed, missing and cross-org anchors", async (kind) => {
  for (const patch of [
    { kind: "unknown" },
    { personId: "bad" },
    { organizationId: "bad" },
    { personId: randomUUID() },
    { personId: fixture.admin.id },
    { organizationId: fixture.other.id },
    { organizationId: randomUUID() },
    { scopes: ["*"] },
  ]) {
    await refuse({ ...ref(kind), ...patch } as Reference);
  }
  const anchorFields =
    kind === "ui"
      ? ["userId"]
      : kind === "api"
        ? ["credentialId"]
        : ["credentialId", "userId", "clientId"];
  for (const field of anchorFields) {
    await refuse({ ...ref(kind), [field]: "" } as Reference);
    await refuse({ ...ref(kind), [field]: randomUUID() } as Reference);
  }
  await t.db
    .update(orgMemberships)
    .set({ role: "evaluator" })
    .where(eq(orgMemberships.id, fixture.seat.id));
  await refuse(ref(kind));
  await t.db.delete(orgMemberships).where(eq(orgMemberships.id, fixture.seat.id));
  await refuse(ref(kind));
});

it("A2: the key arm asks the edition the reference's ids and the person's token; the module's null refuses, community refuses, the UI and OAuth arms are untouched", async () => {
  expect(await capture(ref("api"))).toEqual({
    viewer: { side: "staff", personId: fixture.person.id },
    attribution: {
      kind: "api",
      subjectToken: fixture.person.subjectToken,
      credentialId: fixture.key.id,
    },
  });
  expect(keys.publicationCalls).toHaveLength(1);
  const { db: handed, ...asked } = keys.publicationCalls[0] ?? { db: undefined };
  expect(asked).toEqual({
    credentialId: fixture.key.id,
    organizationId: fixture.org.id,
    personId: fixture.person.id,
    subjectToken: fixture.person.subjectToken,
  });
  // The question carries the choke's own transaction — the member only a transaction has.
  expect(typeof (handed as { rollback?: unknown } | undefined)?.rollback).toBe("function");
  expect(keys.calls).toEqual([]);
  // The module refuses: revoked, expired, read-only, another person's — one null.
  const refusing = await bootKeys(() => null);
  await refuse(ref("api"));
  expect(refusing.publicationCalls).toHaveLength(1);
  // Community holds no key store: no key publishes, and the other arms stand.
  await restoreCommunityEdition();
  await refuse(ref("api"));
  expect((await capture(ref("ui"))).viewer).toEqual({ side: "staff", personId: fixture.person.id });
  expect((await capture(ref("oauth"))).attribution).toMatchObject({ kind: "oauth" });
});
it("A2: OAuth scope, user/client and access expiry are revalidated", async () => {
  const otherUser = randomUUID(),
    otherClient = randomUUID();
  await t.db.execute(sql`INSERT INTO staff_auth_users (id, organization_id, person_id, name, email)
    VALUES (${otherUser}, ${fixture.org.id}, ${fixture.person.id}, 'other', 'other@example.com')`);
  await t.db.execute(sql`INSERT INTO staff_auth_oauth_clients (client_id, redirect_uris)
    VALUES (${otherClient}, ARRAY['https://example.com/cb'])`);
  await refuse({ ...ref("oauth"), userId: otherUser } as Reference);
  await refuse({ ...ref("oauth"), clientId: otherClient } as Reference);
  for (const scopes of [[], ["posting:read"], ["*", "posting:read"]]) {
    await t.db.update(tokens).set({ scopes }).where(eq(tokens.id, fixture.token.id));
    await refuse(ref("oauth"));
  }
  await t.db
    .update(tokens)
    .set({ scopes: ["posting:write"], expiresAt: sql`clock_timestamp()` })
    .where(eq(tokens.id, fixture.token.id));
  await refuse(ref("oauth")); // Expired access token: the refresh token alone is no authority.
  await t.db
    .update(tokens)
    .set({ expiresAt: sql`clock_timestamp() + interval '1 hour'`, revoked: sql`clock_timestamp()` })
    .where(eq(tokens.id, fixture.token.id));
  await refuse(ref("oauth")); // Revoked inside its window: the 1.7 store's revocation mark.
  await t.db.update(tokens).set({ revoked: null }).where(eq(tokens.id, fixture.token.id));
  expect((await capture(ref("oauth"))).attribution).toMatchObject({ kind: "oauth" });
  // The panel's own revoke writes that same mark: the row stays,
  // stamped, and reads as not fresh — the choke's write, not a test's.
  await revokeOAuthConnectionForOrgMember(
    t.db,
    { organizationId: fixture.org.id },
    { personId: fixture.person.id, clientId: fixture.client.clientId },
  );
  const stamped = first(await t.db.select().from(tokens).where(eq(tokens.id, fixture.token.id)));
  expect(stamped.revoked).toBeInstanceOf(Date);
  await refuse(ref("oauth"));
  await t.db.update(tokens).set({ revoked: null }).where(eq(tokens.id, fixture.token.id));
  await t.db
    .update(users)
    .set({ organizationId: fixture.other.id })
    .where(eq(users.id, fixture.user.id));
  await refuse(ref("ui"));
  await refuse(ref("oauth"));
  await t.db
    .update(users)
    .set({ organizationId: fixture.org.id, personId: fixture.admin.id })
    .where(eq(users.id, fixture.user.id));
  await refuse(ref("ui"));
  await refuse(ref("oauth"));
  await t.db
    .update(users)
    .set({ personId: fixture.person.id })
    .where(eq(users.id, fixture.user.id));
  await t.db.delete(tokens).where(eq(tokens.id, fixture.token.id));
  await refuse(ref("oauth"));
});
it("A2: unbound keys retain a null viewer and the actor's distinct attribution", async () => {
  // An unbound key: the module answers nobody in view, for any person asked.
  await bootKeys(({ credentialId }) =>
    credentialId === fixture.key.id ? { viewerPersonId: null } : null,
  );
  expect(await capture(ref("api"))).toEqual({
    viewer: { side: "staff", personId: null },
    attribution: {
      kind: "api",
      subjectToken: fixture.person.subjectToken,
      credentialId: fixture.key.id,
    },
  });
  await refuse({ ...ref("api"), personId: randomUUID() });
  await refuse({ ...ref("api"), organizationId: fixture.other.id });
  await t.db
    .update(orgMemberships)
    .set({ role: "evaluator" })
    .where(eq(orgMemberships.id, fixture.seat.id));
  await refuse(ref("api"));
  await t.db.delete(orgMemberships).where(eq(orgMemberships.id, fixture.seat.id));
  await refuse(ref("api"));
});

// The key's own revocation is the module's: the core holds no lock
// on a row it does not have, so only the seat's removal races the api kind.
// The removal is raced on the api kind alone: only there does the seat's own
// lock stop the race, where the ui and oauth kinds also lock a row that does.
const races = [
  { kind: "oauth", operation: "revoke" },
  { kind: "api", operation: "remove" },
] as const;
it.each(races)("A3: $operation $kind in both commit orders", async ({ kind, operation }) => {
  const writer = (tx: Transaction) =>
    operation === "remove"
      ? removeOrgMember(tx, { organizationId: fixture.org.id }, { personId: fixture.person.id })
      : revokeOAuthConnectionForOrgMember(
          tx,
          { organizationId: fixture.org.id },
          { personId: fixture.person.id, clientId: fixture.client.clientId },
        );
  await pair(t, async (a, b, blocked, hold, jobs) => {
    let entered = false;
    // Nested helper has returned; its locks must survive until this outer commit.
    const first = observe(
      jobs,
      withTransaction(a, async (tx) => {
        await authorize(tx, ref(kind), async () => {});
        entered = true;
        await hold.wait();
      }),
    );
    await until(async () => entered);
    const second = observe(jobs, withTransaction(b, writer));
    await blocked();
    hold.release();
    expect((await first).error).toBeUndefined();
    expect((await second).error).toBeUndefined();
  });
  await refuse(ref(kind));
  await truncateAll(t.db);
  fixture = await seed();
  await pair(t, async (a, b, blocked, hold, jobs) => {
    let mutated = false;
    const first = observe(
      jobs,
      withTransaction(a, async (tx) => {
        await writer(tx);
        mutated = true;
        await hold.wait();
      }),
    );
    await until(async () => mutated);
    const callback = vi.fn(async () => {});
    const second = observe(jobs, authorize(b, ref(kind), callback));
    await blocked();
    hold.release();
    expect((await first).error).toBeUndefined();
    expect((await second).error).toBeInstanceOf(Refused);
    expect(callback).not.toHaveBeenCalled();
  });
});

// The key's expiry is the module's to judge at the ask; the OAuth
// token's expiry stays the core's, re-read at the write.
const freshnessCases = [
  { kind: "oauth" as const, initial: true, explicit: false, expiring: true },
  { kind: "oauth" as const, initial: false, explicit: false, expiring: true },
  { kind: "oauth" as const, initial: false, explicit: true, expiring: false },
];
it.each(freshnessCases)(
  "A3: freshness $kind initial=$initial explicit=$explicit expiring=$expiring",
  async ({ kind, initial, explicit, expiring }) => {
    let escaped: (() => Promise<void>) | undefined;
    const table = tokens;
    const id = fixture.token.id;
    const expires = tokens.expiresAt;
    if (expiring)
      await t.db.execute(
        sql`UPDATE ${table} SET ${sql.identifier(expires.name)} = clock_timestamp() + interval '1 second' WHERE id = ${id}`,
      );
    await pair(t, async (a, b, blocked, hold, jobs) => {
      let locked = false;
      const first = observe(
        jobs,
        withTransaction(a, async (tx) => {
          if (initial) await tx.execute(sql`SELECT id FROM ${table} WHERE id = ${id} FOR UPDATE`);
          else
            await tx.execute(
              sql`SELECT id FROM organizations WHERE id = ${fixture.other.id} FOR UPDATE`,
            );
          locked = true;
          await hold.wait();
        }),
      );
      await until(async () => locked);
      const callback = vi.fn(async ({ tx, assertFresh }: AuthorityContext) => {
        escaped = assertFresh;
        await tx.execute(
          sql`SELECT id FROM organizations WHERE id = ${fixture.other.id} FOR UPDATE`,
        );
        if (explicit) await assertFresh();
        await effect(tx);
      });
      const second = observe(jobs, authorize(b, ref(kind), callback));
      await blocked();
      if (expiring)
        await until(
          async () =>
            (
              await t.db.execute(
                sql`SELECT ${expires} <= clock_timestamp() expired FROM ${table} WHERE id = ${id}`,
              )
            ).rows[0]?.expired === true,
        );
      hold.release();
      expect((await first).error).toBeUndefined();
      if (expiring) {
        expect((await second).error).toBeInstanceOf(Refused);
        await unchanged();
      } else {
        expect((await second).error).toBeUndefined();
        expect(await effectName()).toBe("written");
      }
      expect(callback).toHaveBeenCalledTimes(initial ? 0 : 1);
    });
    if (escaped) await expect(escaped()).rejects.toBeInstanceOf(Refused);
  },
);
it("A3: callback failure rolls back its savepoint, releases locks, and closes freshness", async () => {
  let escaped: (() => Promise<void>) | undefined;
  const failure = new Error("fixture failure");
  await pair(t, async (a, b, blocked, hold, jobs) => {
    let entered = false;
    const first = observe(
      jobs,
      withTransaction(a, async (tx) => {
        await expect(
          authorize(tx, ref("oauth"), async (context) => {
            escaped = context.assertFresh;
            await effect(context.tx);
            entered = true;
            await hold.wait();
            throw failure;
          }),
        ).rejects.toBe(failure);
        // The concurrent revoke lands once the failed callback's locks are
        // released: the row stays, stamped `revoked`.
        await until(
          async () =>
            (
              await t.db
                .select({ revoked: tokens.revoked })
                .from(tokens)
                .where(eq(tokens.id, fixture.token.id))
            )[0]?.revoked != null,
        );
      }),
    );
    await until(async () => entered);
    const second = observe(
      jobs,
      revokeOAuthConnectionForOrgMember(
        b,
        { organizationId: fixture.org.id },
        { personId: fixture.person.id, clientId: fixture.client.clientId },
      ),
    );
    await blocked();
    hold.release();
    expect((await first).error).toBeUndefined();
    expect((await second).error).toBeUndefined();
  });
  await unchanged();
  await expect(escaped?.()).rejects.toBeInstanceOf(Refused);
});
