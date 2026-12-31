import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  erasePerson,
  getDb,
  leaveOrganization,
  markStaffOnboarded,
  organizations,
  orgMemberships,
  persons,
  staffAuthAccounts,
  staffAuthSessions,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION, type OrgMemberRole } from "@matchwire/schema";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createNonDbErasureEdges } from "../erasure-edges.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { removeMember } from "../org.server";
import { deleteCandidateAccountForPerson } from "../profile.server";
import { loader as accountLoader } from "../routes/api-org-settings-account";
import { loader as homeLoader } from "../routes/org-home";
import { getCandidateSession, requireCandidateSession } from "../session.server";
import { getStaffSession, requireStaffSession } from "../staff-session.server";
import { signUpCandidate } from "./candidate-actions.server";
import { getCandidateAuth } from "./candidate.server";
import { acceptInvitation, changeStaffPassword, signInStaff } from "./staff-actions.server";
import { getStaffAuth } from "./staff.server";

/**
 * A session ends with its login row, in the configuration that HAS the
 * Upstash env pair (ADR-0031): every writer that ends a person's
 * access is walked once, and the cookie that passed a moment ago is refused
 * at the session read, at the session gate and at two loaders behind it.
 * The realm instances are the app's own (`getStaffAuth` / `getCandidateAuth`),
 * built while the env pair is set, and the Redis they reach is an in-memory
 * stand-in for the rate limiter's client. Ending a person's
 * access asks Redis for nothing: the stand-in counts every delete and then
 * refuses it, so a writer that reaches for one fails its walk.
 */

interface FakeEntry {
  value: string;
  count?: number;
  expiresAt?: number;
}

const redis = vi.hoisted(() => {
  const store = new Map<string, FakeEntry>();
  const calls = { del: 0 };
  const live = (key: string): FakeEntry | undefined => {
    const entry = store.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };
  // The whole surface a session mirror would need, so a mirror that comes
  // back lands here and the key-shape assertions below see it.
  const client = {
    get: async (key: string) => live(key)?.value ?? null,
    set: async (key: string, value: string, opts?: { ex: number }) => {
      store.set(key, {
        value,
        ...(opts === undefined ? {} : { expiresAt: Date.now() + opts.ex * 1_000 }),
      });
      return "OK";
    },
    del: async (_key: string): Promise<number> => {
      calls.del += 1;
      throw new Error("redis is down");
    },
    getdel: async (key: string) => {
      const entry = live(key);
      store.delete(key);
      return entry?.value ?? null;
    },
    incr: async (key: string) => {
      const entry = live(key);
      const count = (entry?.count ?? 0) + 1;
      store.set(key, { ...(entry ?? {}), value: String(count), count });
      return count;
    },
    expire: async (key: string, seconds: number, option?: "NX") => {
      const entry = live(key);
      if (entry === undefined) return 0;
      if (option === "NX" && entry.expiresAt !== undefined) return 0;
      entry.expiresAt = Date.now() + seconds * 1_000;
      return 1;
    },
  };
  return { store, calls, client };
});

vi.mock("@matchwire/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/cache")>()),
  getRateLimitRedis: () => redis.client,
}));

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  // Set before the first `getStaffAuth()` / `getCandidateAuth()`: the realm
  // instances read the pair once, when they are built.
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.integration.example");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "integration-token");
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  vi.unstubAllEnvs();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  redis.store.clear();
  redis.calls.del = 0;
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

const withCookie = (cookie: string, url = "http://localhost/org") =>
  new Request(url, { headers: { cookie } });

interface Staff {
  cookie: string;
  personId: string;
  authUserId: string;
}

/** Invite + accept + sign in one staff member through the product's own doors. */
async function staffSession(role: OrgMemberRole = "member"): Promise<Staff> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const [user] = await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, email));
  if (user === undefined) throw new Error("staff auth user missing after acceptance");
  return { cookie: cookieOf(signedIn.headers), personId: user.personId, authUserId: user.id };
}

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (error: unknown) => error,
  );

/** Run a route loader as the router would, returning what it threw (or undefined). */
async function loaderThrow(
  loader: (args: never) => Promise<unknown>,
  cookie: string,
  url: string,
): Promise<unknown> {
  const request = withCookie(cookie, url);
  const context = new RouterContextProvider();
  let thrown: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    thrown = await thrownBy(() => loader({ request, context, params: {} } as never));
    return new Response(null);
  });
  return thrown;
}

function expectSignInRedirect(thrown: unknown, location: string): void {
  expect(thrown).toBeInstanceOf(Response);
  expect((thrown as Response).status).toBe(302);
  expect((thrown as Response).headers.get("location")).toBe(location);
}

/** The cookie passes the session read and the session gate. */
async function expectStaffSessionPasses(staff: Staff): Promise<void> {
  expect((await getStaffSession(withCookie(staff.cookie)))?.personId).toBe(staff.personId);
  expect((await requireStaffSession(withCookie(staff.cookie))).personId).toBe(staff.personId);
}

/** The cookie passes all four reads — the "before" half of every walk. */
async function expectStaffCookiePasses(staff: Staff): Promise<void> {
  await expectStaffSessionPasses(staff);
  expect(await loaderThrow(homeLoader, staff.cookie, "http://localhost/org")).toBeUndefined();
  expect(
    await loaderThrow(accountLoader, staff.cookie, "http://localhost/api/org-settings-account"),
  ).toBeUndefined();
}

/** The same cookie is refused at all four reads. */
async function expectStaffCookieRefused(staff: Staff): Promise<void> {
  expect(await getStaffSession(withCookie(staff.cookie))).toBeNull();
  expectSignInRedirect(
    await thrownBy(() => requireStaffSession(withCookie(staff.cookie))),
    "/org/signin?returnTo=%2Forg",
  );
  expectSignInRedirect(
    await loaderThrow(homeLoader, staff.cookie, "http://localhost/org"),
    "/org/signin?returnTo=%2Forg",
  );
  expectSignInRedirect(
    await loaderThrow(accountLoader, staff.cookie, "http://localhost/api/org-settings-account"),
    // An `/api/` path is not a destination sign-in restores.
    "/org/signin",
  );
}

describe("revoking access with both Redis variables configured", () => {
  const staffWalks: readonly [string, (staff: Staff) => Promise<void>][] = [
    [
      "administrator removal",
      async (staff) => {
        expect(await removeMember({ organizationId }, { personId: staff.personId })).toEqual({
          ok: true,
        });
      },
    ],
    [
      "voluntary departure",
      async (staff) => {
        await leaveOrganization(getDb(), { organizationId }, { personId: staff.personId });
      },
    ],
    [
      "permanent deletion of a staff account by its owner",
      async (staff) => {
        await erasePerson(getDb(), staff.personId, createNonDbErasureEdges());
      },
    ],
    [
      "deleting a session directly in SQL",
      async (staff) => {
        await t.db.delete(staffAuthUsers).where(eq(staffAuthUsers.id, staff.authUserId));
      },
    ],
  ];

  it.each(staffWalks)("%s immediately invalidates the same cookie", async (_name, end) => {
    await staffSession("admin");
    const staff = await staffSession("member");
    // An onboarded member: the home loader answers instead of sending them to setup.
    await markStaffOnboarded(getDb(), { organizationId }, { personId: staff.personId });
    await expectStaffCookiePasses(staff);

    await end(staff);

    await expectStaffCookieRefused(staff);
  });

  it("deleting a candidate account immediately invalidates the same cookie", async () => {
    const signedUp = await signUpCandidate(new Request("http://localhost/signin"), {
      email: `cand-${randomUUID()}@example.com`,
      password: "correct horse battery",
    });
    if (!signedUp.ok) throw new Error("candidate sign-up failed");
    const cookie = cookieOf(signedUp.headers);
    const before = await getCandidateSession(withCookie(cookie, "http://localhost/profile"));
    if (before === null) throw new Error("candidate session missing after sign-up");
    await requireCandidateSession(withCookie(cookie, "http://localhost/profile"), {
      skipLegalGate: true,
    });

    expect(await deleteCandidateAccountForPerson(before.personId)).toEqual({
      ok: true,
      outcome: "erased",
    });

    expect(await getCandidateSession(withCookie(cookie, "http://localhost/profile"))).toBeNull();
    expectSignInRedirect(
      await thrownBy(() =>
        requireCandidateSession(withCookie(cookie, "http://localhost/profile"), {
          skipLegalGate: true,
        }),
      ),
      "/signin?returnTo=%2Fprofile",
    );
  });

  it("configures both authentication realms with Redis variables but leaves Redis empty after sign-in", async () => {
    // The walks in this file mean nothing unless the realms were built with
    // the env pair: the Redis counting storage is its one visible mark.
    expect(getStaffAuth().options.rateLimit?.customStorage).toBeDefined();
    expect(getCandidateAuth().options.rateLimit?.customStorage).toBeDefined();
    const staff = await staffSession("admin");
    const signedUp = await signUpCandidate(new Request("http://localhost/signin"), {
      email: `cand-${randomUUID()}@example.com`,
      password: "correct horse battery",
    });
    if (!signedUp.ok) throw new Error("candidate sign-up failed");
    await expectStaffSessionPasses(staff);
    expect(
      await getCandidateSession(withCookie(cookieOf(signedUp.headers), "http://localhost/profile")),
    ).not.toBeNull();

    // The limiter is off outside production, so the realms have no reason
    // to touch Redis at all: any key here is a mirror.
    expect([...redis.store.keys()]).toEqual([]);
  });

  it("rejects removing the last administrator without invalidating the cookie, changing rows or deleting Redis keys", async () => {
    const admin = await staffSession("admin");
    await expectStaffSessionPasses(admin);
    const rowsBefore = {
      users: (await t.db.select().from(staffAuthUsers)).length,
      sessions: (await t.db.select().from(staffAuthSessions)).length,
      memberships: (await t.db.select().from(orgMemberships)).length,
    };
    redis.calls.del = 0;

    expect(await removeMember({ organizationId }, { personId: admin.personId })).toEqual({
      error: "last_admin",
    });

    await expectStaffSessionPasses(admin);
    expect({
      users: (await t.db.select().from(staffAuthUsers)).length,
      sessions: (await t.db.select().from(staffAuthSessions)).length,
      memberships: (await t.db.select().from(orgMemberships)).length,
    }).toEqual(rowsBefore);
    expect(redis.calls.del).toBe(0);
  });

  it("accepts the replacement session cookie after the initial password change", async () => {
    // Mirror bootstrap-admin's direct inserts: requirePasswordChange=true.
    const email = `bootstrap-${randomUUID()}@example.com`;
    const password = "bootstrap initial 12";
    const personId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Bootstrap Admin",
          email,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Bootstrap Admin" } },
        })
        .returning(),
    ).id;
    await t.db.insert(orgMemberships).values({ organizationId, personId, role: "admin" });
    const staffUser = first(
      await t.db
        .insert(staffAuthUsers)
        .values({
          organizationId,
          personId,
          name: "Bootstrap Admin",
          email,
          emailVerified: true,
          requirePasswordChange: true,
        })
        .returning(),
    );
    await t.db.insert(staffAuthAccounts).values({
      userId: staffUser.id,
      accountId: staffUser.id,
      providerId: "credential",
      password: await hashPassword(password),
    });
    const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
      email,
      password,
    });
    if (!signedIn.ok) throw new Error("staff sign-in failed");
    expectSignInRedirect(
      await thrownBy(() => requireStaffSession(withCookie(cookieOf(signedIn.headers)))),
      "/org/onboarding?returnTo=%2Forg",
    );

    const changed = await changeStaffPassword(withCookie(cookieOf(signedIn.headers)), {
      currentPassword: password,
      newPassword: "a chosen new pass 9",
      confirmPassword: "a chosen new pass 9",
    });
    if (!changed.ok) throw new Error("password change failed");

    const session = await requireStaffSession(withCookie(cookieOf(changed.headers)));
    expect(session.requirePasswordChange).toBe(false);
  });
});
