import { randomUUID } from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import {
  type AccountCommit,
  accountAfterCommitSlot,
  editionMetadataSlot,
  type OrgSignupIssuance,
} from "@matchwire/edition";
import { openSharedDb } from "./client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  completeOrgSignup,
  createOrgSignupRequest,
  hashOrgSignupToken,
  ORG_SIGNUP_TTL_MS,
  OrgSignupEmailInUseError,
  OrgSignupInvalidTokenError,
  peekOrgSignupRequest,
  purgeExpiredOrgSignups,
} from "./org-signup";
import {
  organizations,
  orgMemberships,
  orgSignupRequests,
  persons,
  staffAuthAccounts,
  staffAuthUsers,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { behindUncommitted } from "./testing/lock-race";
import {
  recordOrgSignupIssuances,
  registerOrgSignupIssuanceHooks,
} from "./testing/org-signup-issuance";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

async function expectError(
  promise: Promise<unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: error-class constructor for instanceof.
  kind: new (...args: any[]) => Error,
): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(kind);
  return error as Error;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const input = (overrides: Partial<Parameters<typeof createOrgSignupRequest>[1]> = {}) => ({
  companyName: "Test Ltd.",
  founderName: "Taro Founder",
  email: "founder@example.com",
  locale: "ja",
  ...overrides,
});

const deliverNothing = async () => undefined;

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

describe("createOrgSignupRequest", () => {
  it("writes ONE pending row (normalized email, sha256 token, 24h expiry) and issues nothing (AC1 core)", async () => {
    const deliver = vi.fn(async (_mail: { token: string; email: string }) => undefined);
    const before = Date.now();
    const created = await createOrgSignupRequest(
      t.db,
      input({ email: "  Founder@Example.COM " }),
      deliver,
    );
    expect(created.email).toBe("founder@example.com");
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      token: created.token,
      email: "founder@example.com",
      requestId: created.requestId,
      appliedAt: created.appliedAt,
    });

    const rows = await t.db.select().from(orgSignupRequests);
    expect(rows).toHaveLength(1);
    const row = first(rows);
    expect(row.email).toBe("founder@example.com");
    expect(row.tokenHash).toBe(hashOrgSignupToken(created.token));
    expect(row.tokenHash).not.toContain(created.token);
    expect(row.consumedAt).toBeNull();
    expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(before + ORG_SIGNUP_TTL_MS);
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + ORG_SIGNUP_TTL_MS);

    // Verification precedes persistence (ADR-0120): nothing is issued yet.
    expect(await t.db.select().from(organizations)).toHaveLength(0);
    expect(await t.db.select().from(persons)).toHaveLength(0);
    expect(await t.db.select().from(orgMemberships)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
  });

  it("rolls the ledger row back when delivery fails (OQ4)", async () => {
    await expectError(
      createOrgSignupRequest(t.db, input(), async () => {
        throw new Error("smtp misconfigured");
      }),
      Error,
    );
    expect(await t.db.select().from(orgSignupRequests)).toHaveLength(0);
  });

  it("hands the token over with the row committed and no connection held", async () => {
    const { db, pool } = openSharedDb(t.url);
    try {
      const seen = { lent: -1, read: 0 };
      await createOrgSignupRequest(db, input(), async () => {
        seen.lent = pool.totalCount - pool.idleCount;
        seen.read = (await db.select().from(orgSignupRequests)).length;
      });
      expect(seen).toEqual({ lent: 0, read: 1 });
    } finally {
      await pool.end();
    }
  });

  it("puts the pending application back when a re-submission's delivery fails — the earlier link works", async () => {
    const earlier = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const [before] = await t.db.select().from(orgSignupRequests);
    await expectError(
      createOrgSignupRequest(
        t.db,
        input({ companyName: "Renamed Ltd.", founderName: "Jiro Alias", locale: "en" }),
        async () => {
          throw new Error("smtp misconfigured");
        },
      ),
      Error,
    );
    const rows = await t.db.select().from(orgSignupRequests);
    expect(rows).toHaveLength(1);
    const { updatedAt: _then, ...restored } = first(rows);
    const { updatedAt: _now, ...expected } = before ?? {};
    expect(restored).toEqual(expected);
    expect(await peekOrgSignupRequest(t.db, { token: earlier.token })).toEqual({
      companyName: "Test Ltd.",
      email: "founder@example.com",
    });
  });

  it("leaves a later application's link alone when the earlier one's delivery fails", async () => {
    let later: Awaited<ReturnType<typeof createOrgSignupRequest>> | undefined;
    await expectError(
      createOrgSignupRequest(t.db, input(), async () => {
        later = await createOrgSignupRequest(
          t.db,
          input({ companyName: "Renamed Ltd." }),
          deliverNothing,
        );
        throw new Error("smtp misconfigured");
      }),
      Error,
    );
    if (later === undefined) throw new Error("the later application did not run");
    expect(await peekOrgSignupRequest(t.db, { token: later.token })).toEqual({
      companyName: "Renamed Ltd.",
      email: "founder@example.com",
    });
  });

  it("leaves an application the founder completed alone when its delivery is then reported failed", async () => {
    const passwordHash = await hashPassword("correct horse battery staple");
    await expectError(
      createOrgSignupRequest(t.db, input(), async ({ token }) => {
        await completeOrgSignup(t.db, { token, passwordHash });
        throw new Error("smtp timed out");
      }),
      Error,
    );
    const rows = await t.db.select().from(orgSignupRequests);
    expect(rows.map((row) => row.consumedAt !== null)).toEqual([true]);
  });

  it("still rejects with the delivery's error when the application cannot be taken back, and warns with the row alone", async () => {
    const { db, pool } = openSharedDb(t.url);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      let mailed: string | undefined;
      const failure = new Error("smtp misconfigured");
      await expect(
        createOrgSignupRequest(db, input(), async ({ token }) => {
          mailed = token;
          await pool.end();
          throw failure;
        }),
      ).rejects.toBe(failure);
      const [row] = await t.db.select().from(orgSignupRequests);
      expect(row?.tokenHash).toBe(hashOrgSignupToken(mailed ?? ""));
      expect(warn.mock.calls).toEqual([
        [
          "createOrgSignupRequest: the request written before a failed delivery was not restored",
          { requestId: row?.id },
        ],
      ]);
    } finally {
      warn.mockRestore();
      if (!pool.ended) await pool.end();
    }
  });

  it("refuses an email that already holds a staff account, writing nothing (AC4)", async () => {
    await seedStaffAccount("founder@example.com");
    await expectError(
      createOrgSignupRequest(t.db, input(), deliverNothing),
      OrgSignupEmailInUseError,
    );
    expect(await t.db.select().from(orgSignupRequests)).toHaveLength(0);
  });

  it("replaces the pending row on re-submission — old token dead, new token live, active ≤ 1 (AC6)", async () => {
    const firstRequest = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const second = await createOrgSignupRequest(
      t.db,
      input({ companyName: "Renamed Ltd." }),
      deliverNothing,
    );
    const rows = await t.db.select().from(orgSignupRequests);
    expect(rows).toHaveLength(1);
    expect(first(rows).companyName).toBe("Renamed Ltd.");
    expect(first(rows).tokenHash).toBe(hashOrgSignupToken(second.token));

    await expectError(
      completeOrgSignup(t.db, { token: firstRequest.token, passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );
    const completed = await completeOrgSignup(t.db, {
      token: second.token,
      passwordHash: await hashPassword("fresh-password-1"),
    });
    expect(completed.companyName).toBe("Renamed Ltd.");
  });
});

describe("completeOrgSignup", () => {
  it("issues org + person + admin membership + verified staff user + credential account in one transaction and consumes the row (AC2 core)", async () => {
    const created = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const completed = await completeOrgSignup(t.db, {
      token: created.token,
      passwordHash: await hashPassword("first-password-1"),
    });

    const org = first(await t.db.select().from(organizations));
    expect(org.id).toBe(completed.organizationId);
    expect(org.name).toBe("Test Ltd.");
    // Organization policy default applies — founders are NOT special-cased.
    expect(org.requireStaffTwoFactor).toBe(true);

    const person = first(await t.db.select().from(persons));
    expect(person.id).toBe(completed.personId);
    expect(person.email).toBe("founder@example.com");
    expect(person.name).toBe("Taro Founder");
    expect(completed.personCreated).toBe(true);

    const membership = first(await t.db.select().from(orgMemberships));
    expect(membership).toMatchObject({
      organizationId: org.id,
      personId: person.id,
      role: "admin",
    });

    const staffUser = first(await t.db.select().from(staffAuthUsers));
    expect(staffUser.id).toBe(completed.staffUserId);
    expect(staffUser).toMatchObject({
      organizationId: org.id,
      personId: person.id,
      email: "founder@example.com",
      emailVerified: true,
      requirePasswordChange: false,
    });

    const account = first(await t.db.select().from(staffAuthAccounts));
    expect(account).toMatchObject({
      userId: staffUser.id,
      accountId: staffUser.id,
      providerId: "credential",
    });
    // The stored hash is better-auth scrypt — /org/signin verifies it (the
    // full sign-in proof lives in the web tier's integration test).
    expect(account.password).not.toBeNull();
    expect(
      await verifyPassword({ hash: account.password as string, password: "first-password-1" }),
    ).toBe(true);

    const ledger = first(await t.db.select().from(orgSignupRequests));
    expect(ledger.consumedAt).not.toBeNull();
  });

  it("refuses unknown, expired, and consumed tokens with ONE indistinguishable error; a consumed re-POST issues no second org (AC5)", async () => {
    const unknownError = await expectError(
      completeOrgSignup(t.db, { token: "no-such-token", passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );

    const expired = await createOrgSignupRequest(
      t.db,
      input({ email: "expired@example.com" }),
      deliverNothing,
    );
    await t.db
      .update(orgSignupRequests)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(orgSignupRequests.tokenHash, hashOrgSignupToken(expired.token)));
    const expiredError = await expectError(
      completeOrgSignup(t.db, { token: expired.token, passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );

    const consumed = await createOrgSignupRequest(t.db, input(), deliverNothing);
    await completeOrgSignup(t.db, {
      token: consumed.token,
      passwordHash: await hashPassword("consumed-password-1"),
    });
    const consumedError = await expectError(
      completeOrgSignup(t.db, { token: consumed.token, passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );

    // Indistinguishable: one class, one message — no state oracle.
    expect(expiredError.message).toBe(unknownError.message);
    expect(consumedError.message).toBe(unknownError.message);
    expect(await t.db.select().from(organizations)).toHaveLength(1);
  });

  it("aborts with zero issued residue when a staff account appeared for the email meanwhile (AC4)", async () => {
    const created = await createOrgSignupRequest(t.db, input(), deliverNothing);
    // An invitation acceptance (another organization) claims the email in between.
    await seedStaffAccount("founder@example.com");
    const orgsBefore = (await t.db.select().from(organizations)).length;
    const personsBefore = (await t.db.select().from(persons)).length;

    await expectError(
      completeOrgSignup(t.db, { token: created.token, passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );

    expect((await t.db.select().from(organizations)).length).toBe(orgsBefore);
    expect((await t.db.select().from(persons)).length).toBe(personsBefore);
    expect(await t.db.select().from(orgMemberships)).toHaveLength(0);
    // The whole transaction rolled back — consumption included.
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).toBeNull();
  });

  it("rides an existing candidate person — one persons row, both realms anchored to it (AC8 core)", async () => {
    const candidate = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing Candidate",
          email: "founder@example.com",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Existing Candidate" },
          },
        })
        .returning(),
    );
    const created = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const completed = await completeOrgSignup(t.db, {
      token: created.token,
      passwordHash: await hashPassword("rider-password-1"),
    });

    expect(completed.personCreated).toBe(false);
    expect(completed.personId).toBe(candidate.id);
    expect(await t.db.select().from(persons)).toHaveLength(1);
    // The existing person's identity is untouched by the ride-along.
    expect(first(await t.db.select().from(persons)).name).toBe("Existing Candidate");
    expect(first(await t.db.select().from(staffAuthUsers)).personId).toBe(candidate.id);
  });

  it("a same-email person created by another writer while the completion runs: the organization is issued on that person", async () => {
    const email = "founder.race@example.com";
    const created = await createOrgSignupRequest(t.db, input({ email }), deliverNothing);
    const passwordHash = await hashPassword("first-password-1");
    const { held: winnerId, outcome } = await behindUncommitted(
      t,
      async (tx) =>
        first(
          await tx
            .insert(persons)
            .values({
              name: "Registered Earlier",
              email,
              resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: {} },
            })
            .returning({ id: persons.id }),
        ).id,
      (b) => completeOrgSignup(b, { token: created.token, passwordHash }),
    );

    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ personId: winnerId, personCreated: false });
    expect(await t.db.select().from(persons).where(eq(persons.email, email))).toHaveLength(1);
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).not.toBeNull();
    const org = first(await t.db.select().from(organizations));
    expect(await t.db.select().from(organizations)).toHaveLength(1);
    expect(await t.db.select().from(orgMemberships)).toMatchObject([
      { organizationId: org.id, personId: winnerId, role: "admin" },
    ]);
    expect(await t.db.select().from(staffAuthUsers)).toMatchObject([
      { organizationId: org.id, personId: winnerId, email },
    ]);
  });

  it("succeeds from an empty database AND alongside N orgs — same name, same domain, free mail (AC9)", async () => {
    expect(await t.db.select().from(organizations)).toHaveLength(0);
    const bootstrap = await createOrgSignupRequest(
      t.db,
      input({ email: "a@gmail.com", companyName: "Same Name Ltd." }),
      deliverNothing,
    );
    await completeOrgSignup(t.db, {
      token: bootstrap.token,
      passwordHash: await hashPassword("bootstrap-password-1"),
    });

    // Second org: same company name, same free-mail domain — no domain
    // policy exists to refuse it (marketplace posture).
    const second = await createOrgSignupRequest(
      t.db,
      input({ email: "b@gmail.com", companyName: "Same Name Ltd." }),
      deliverNothing,
    );
    await completeOrgSignup(t.db, {
      token: second.token,
      passwordHash: await hashPassword("second-password-1"),
    });

    const orgs = await t.db.select().from(organizations);
    expect(orgs).toHaveLength(2);
    expect(orgs.map((o) => o.name)).toEqual(["Same Name Ltd.", "Same Name Ltd."]);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(2);
  });
});

describe("completeOrgSignup — the issuance's after-commit announcement", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await restoreCommunityEdition();
  });

  it("only the winning confirmation announces the founder and the application version", async () => {
    const hook = oneAfterCommitHook<AccountCommit>();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(accountAfterCommitSlot, [hook]);
    });
    const earlier = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const { token, requestId, appliedAt } = await createOrgSignupRequest(
      t.db,
      input(),
      deliverNothing,
    );
    expect(requestId).toBe(earlier.requestId);
    expect(appliedAt).not.toBe(earlier.appliedAt);
    await expectError(
      createOrgSignupRequest(t.db, input(), async () => {
        throw new Error("smtp misconfigured");
      }),
      Error,
    );
    const pending = first(await t.db.select().from(orgSignupRequests));
    const attempts = [{}, {}];
    const passwordHash = await hashPassword("founder-password");
    const outcomes = await Promise.allSettled(
      attempts.map((operation) => completeOrgSignup(t.db, { token, passwordHash, operation })),
    );
    const winner = outcomes.findIndex((r) => r.status === "fulfilled");
    expect(outcomes.filter((r) => r.status === "rejected")).toHaveLength(1);
    const user = first(await t.db.select().from(staffAuthUsers));
    expect(hook.calls).toEqual([
      {
        event: "organization_created",
        realm: "staff",
        accountId: user.id,
        personId: user.personId,
        organizationId: user.organizationId,
        operation: attempts[winner],
        writtenAt: expect.any(String),
        requestId: pending.id,
        appliedAt: expect.stringContaining(pending.updatedAt.toISOString().slice(0, -1)),
      },
    ]);
    expect(hook.calls[0]?.operation).toBe(attempts[winner]);
    expect(hook.calls[0]).toMatchObject({ requestId, appliedAt });
  });

  it("an empty bundle: the completion resolves, the organization stands, and nothing is reported (AC2)", async () => {
    await registerOrgSignupIssuanceHooks([]);
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    const created = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const completed = await completeOrgSignup(t.db, {
      token: created.token,
      passwordHash: await hashPassword("empty-bundle-password-1"),
    });
    expect(first(await t.db.select().from(organizations)).id).toBe(completed.organizationId);
    expect(reported).not.toHaveBeenCalled();
  });

  it("announces ONE issuance carrying the issued organization's id, AFTER the commit: a hook reads the organization and the membership through its own connection (AC3)", async () => {
    // `t.db` is a pool of its own: rows the completion's transaction has not
    // committed are invisible to it, so a count of 1 is the commit itself.
    const seen: Array<{ organizations: number; memberships: number }> = [];
    const hook = await recordOrgSignupIssuances();
    await registerOrgSignupIssuanceHooks([
      hook,
      {
        id: "test-ee-reads-the-commit",
        run: async ({ organizationId }: OrgSignupIssuance) => {
          const orgs = await t.db
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, organizationId));
          const memberships = await t.db
            .select({ id: orgMemberships.id })
            .from(orgMemberships)
            .where(eq(orgMemberships.organizationId, organizationId));
          seen.push({ organizations: orgs.length, memberships: memberships.length });
        },
      },
    ]);
    const created = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const completed = await completeOrgSignup(t.db, {
      token: created.token,
      passwordHash: await hashPassword("announced-password-1"),
    });
    const org = first(await t.db.select().from(organizations));
    expect(org.id).toBe(completed.organizationId);
    expect(hook.calls).toEqual([{ organizationId: org.id }]);
    // The fact is the id alone — nothing about the founder travels.
    expect(Object.keys(hook.calls[0] ?? {})).toEqual(["organizationId"]);
    expect(seen).toEqual([{ organizations: 1, memberships: 1 }]);
  });

  it("a refused completion announces nothing: unknown, expired and consumed tokens, and an email that gained a staff account meanwhile (AC4)", async () => {
    const hook = await recordOrgSignupIssuances();
    await expectError(
      completeOrgSignup(t.db, { token: "no-such-token", passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );

    const expired = await createOrgSignupRequest(
      t.db,
      input({ email: "expired@example.com" }),
      deliverNothing,
    );
    await t.db
      .update(orgSignupRequests)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(orgSignupRequests.tokenHash, hashOrgSignupToken(expired.token)));
    await expectError(
      completeOrgSignup(t.db, { token: expired.token, passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );

    const taken = await createOrgSignupRequest(
      t.db,
      input({ email: "taken@example.com" }),
      deliverNothing,
    );
    await seedStaffAccount("taken@example.com");
    await expectError(
      completeOrgSignup(t.db, { token: taken.token, passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );
    expect(hook.calls).toEqual([]);

    // One real completion announces once; its consumed token re-POSTed announces nothing more.
    const consumed = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const completed = await completeOrgSignup(t.db, {
      token: consumed.token,
      passwordHash: await hashPassword("consumed-password-1"),
    });
    await expectError(
      completeOrgSignup(t.db, { token: consumed.token, passwordHash: await hashPassword("x") }),
      OrgSignupInvalidTokenError,
    );
    expect(hook.calls).toEqual([{ organizationId: completed.organizationId }]);
  });

  it("a hook that throws fails soft: the completion resolves, the organization stands, and the failure is reported once with the slot and hook ids (AC5)", async () => {
    const boom = new Error("hook failed");
    await registerOrgSignupIssuanceHooks([
      {
        id: "test-ee-throws",
        run: async () => {
          throw boom;
        },
      },
    ]);
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    const created = await createOrgSignupRequest(t.db, input(), deliverNothing);
    const completed = await completeOrgSignup(t.db, {
      token: created.token,
      passwordHash: await hashPassword("fail-soft-password-1"),
    });
    expect(first(await t.db.select().from(organizations)).id).toBe(completed.organizationId);
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).not.toBeNull();
    expect(reported).toHaveBeenCalledExactlyOnceWith(
      "completeOrgSignup: after-commit hook failed — committed rows stand",
      { slotId: "org-signup-after-issuance", hookId: "test-ee-throws" },
      boom,
    );
  });
});

describe("peekOrgSignupRequest", () => {
  it("shows the pending application without consuming; unknown/expired/consumed peek null (GET idempotence)", async () => {
    const created = await createOrgSignupRequest(t.db, input(), deliverNothing);
    // A mail scanner prefetch peeks many times — nothing changes.
    for (let i = 0; i < 3; i += 1) {
      expect(await peekOrgSignupRequest(t.db, { token: created.token })).toEqual({
        companyName: "Test Ltd.",
        email: "founder@example.com",
      });
    }
    expect(first(await t.db.select().from(orgSignupRequests)).consumedAt).toBeNull();
    expect(await peekOrgSignupRequest(t.db, { token: "no-such-token" })).toBeNull();

    await completeOrgSignup(t.db, {
      token: created.token,
      passwordHash: await hashPassword("peek-password-1"),
    });
    expect(await peekOrgSignupRequest(t.db, { token: created.token })).toBeNull();
  });
});

describe("purgeExpiredOrgSignups", () => {
  it("deletes expired-unconsumed past +24h and consumed past +7d, keeping live rows (AC11 core)", async () => {
    const now = new Date("2026-07-01T12:00:00Z");
    const seed = (values: { email: string; expiresAt: Date; consumedAt?: Date }) =>
      t.db.insert(orgSignupRequests).values({
        companyName: "purge",
        founderName: "purge",
        locale: "en",
        tokenHash: randomUUID(),
        ...values,
      });

    // Live pending (expires in the future) — kept.
    await seed({ email: "live@example.com", expiresAt: new Date(now.getTime() + HOUR_MS) });
    // Expired 1h ago — inside the 24h grace, kept.
    await seed({ email: "grace@example.com", expiresAt: new Date(now.getTime() - HOUR_MS) });
    // Expired 25h ago — past the grace, deleted.
    await seed({ email: "stale@example.com", expiresAt: new Date(now.getTime() - 25 * HOUR_MS) });
    // Consumed 6d ago — inside the 7d window, kept.
    const recentConsumedAgoMs = 6 * DAY_MS;
    await seed({
      email: "recent-consumed@example.com",
      expiresAt: new Date(now.getTime() - recentConsumedAgoMs + ORG_SIGNUP_TTL_MS),
      consumedAt: new Date(now.getTime() - recentConsumedAgoMs),
    });
    // Consumed 8d ago — past the window, deleted.
    const oldConsumedAgoMs = 8 * DAY_MS;
    await seed({
      email: "old-consumed@example.com",
      expiresAt: new Date(now.getTime() - oldConsumedAgoMs + ORG_SIGNUP_TTL_MS),
      consumedAt: new Date(now.getTime() - oldConsumedAgoMs),
    });

    const result = await purgeExpiredOrgSignups(t.db, { now });
    expect(result).toEqual({ expiredDeleted: 1, consumedDeleted: 1 });

    const survivors = (await t.db.select().from(orgSignupRequests)).map((row) => row.email).sort();
    expect(survivors).toEqual([
      "grace@example.com",
      "live@example.com",
      "recent-consumed@example.com",
    ]);

    expect(await purgeExpiredOrgSignups(t.db, { now })).toEqual({
      expiredDeleted: 0,
      consumedDeleted: 0,
    });
  });
});

/** A staff account claiming an email (the invitation-acceptance shape). */
async function seedStaffAccount(email: string): Promise<void> {
  const org = first(
    await t.db.insert(organizations).values({ name: "Existing tenant" }).returning(),
  );
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Existing Staff Member",
        email: `staff-person-${randomUUID()}@example.com`,
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Existing Staff Member" },
        },
      })
      .returning(),
  );
  await t.db.insert(staffAuthUsers).values({
    organizationId: org.id,
    personId: person.id,
    name: "Existing Staff Member",
    email,
    emailVerified: true,
  });
}
