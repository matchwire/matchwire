import { randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeCandidateAuth } from "./candidate.server";
import type { AuthRedisProvider } from "./secondary-storage.server";
import { acceptInvitation } from "./staff-actions.server";
import { makeStaffAuth } from "./staff.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "organization A", requireStaffTwoFactor: false })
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

const uniqueEmail = () => `cache-${randomUUID()}@example.com`;
const noMail = async () => {};

/** In-memory Redis fake honoring TTLs — shared `store` = one Redis. */
function createFakeRedis(store = new Map<string, { count: number; expiresAt?: number }>()) {
  const live = (key: string) => {
    const entry = store.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };
  const client: ReturnType<AuthRedisProvider> = {
    incr: async (key) => {
      const entry = live(key);
      const count = (entry?.count ?? 0) + 1;
      store.set(key, { ...(entry ?? {}), count });
      return count;
    },
    expire: async (key, seconds, option) => {
      const entry = live(key);
      if (entry === undefined) return 0;
      if (option === "NX" && entry.expiresAt !== undefined) return 0;
      entry.expiresAt = Date.now() + seconds * 1_000;
      return 1;
    },
  };
  return { client, store };
}

const cacheEnv = {
  UPSTASH_REDIS_REST_URL: "https://redis.integration.example",
  UPSTASH_REDIS_REST_TOKEN: "integration-token",
};

const cookieFrom = (headers: Headers) =>
  headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");

describe("shared rate limiting (production posture)", () => {
  it("alternating sign-in attempts across two instances 429 once the SHARED built-in limit (3/10s) is exceeded", async () => {
    const prodEnv = {
      ...cacheEnv,
      NODE_ENV: "production",
      MW_AUTH_SECRET_CANDIDATE: "integration-secret",
    };
    const { store } = createFakeRedis();
    const instanceA = makeCandidateAuth(
      getDb(),
      prodEnv,
      noMail,
      () => createFakeRedis(store).client,
    );
    const instanceB = makeCandidateAuth(
      getDb(),
      prodEnv,
      noMail,
      () => createFakeRedis(store).client,
    );

    const attempt = (instance: typeof instanceA) =>
      instance.handler(
        new Request("http://localhost/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost",
            // One client IP — the limiter keys on ip|path.
            "x-forwarded-for": "203.0.113.7",
          },
          body: JSON.stringify({ email: uniqueEmail(), password: "wrong password 123" }),
        }),
      );

    // 3 attempts spread over BOTH instances consume the one shared counter…
    const statuses = [
      (await attempt(instanceA)).status,
      (await attempt(instanceB)).status,
      (await attempt(instanceA)).status,
    ];
    expect(statuses).not.toContain(429);
    // …so the 4th is over the limit no matter which instance serves it —
    // single-instance-equivalent (memory storage would allow 3 PER instance).
    expect((await attempt(instanceB)).status).toBe(429);
  });

  it("two candidate instances share the magic-link plugin's 5/60s counter", async () => {
    const prodMailEnv = {
      ...cacheEnv,
      NODE_ENV: "production",
      MW_AUTH_SECRET_CANDIDATE: "integration-secret",
      MW_SMTP_URL: "smtp://localhost:1025",
      MW_SMTP_FROM: "auth@example.com",
    };
    const sendMail = vi.fn(async () => {});
    const { store } = createFakeRedis();
    const instanceA = makeCandidateAuth(
      getDb(),
      prodMailEnv,
      sendMail,
      () => createFakeRedis(store).client,
    );
    const instanceB = makeCandidateAuth(
      getDb(),
      prodMailEnv,
      sendMail,
      () => createFakeRedis(store).client,
    );

    const attempt = (instance: typeof instanceA, email: string) =>
      instance.handler(
        new Request("http://localhost/api/auth/sign-in/magic-link", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost",
            "x-forwarded-for": "203.0.113.8",
          },
          body: JSON.stringify({ email, callbackURL: "/profile" }),
        }),
      );

    const statuses: number[] = [];
    for (let attemptIndex = 0; attemptIndex < 5; attemptIndex += 1) {
      const instance = attemptIndex % 2 === 0 ? instanceA : instanceB;
      statuses.push((await attempt(instance, uniqueEmail())).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    expect((await attempt(instanceB, uniqueEmail())).status).toBe(429);
    expect(sendMail).toHaveBeenCalledTimes(5);
    expect(
      [...store.keys()].some((key) => key === "mw:auth:candidate:203.0.113.8|/sign-in/magic-link"),
    ).toBe(true);
  });
});

describe("a session crosses instances through Postgres (candidate realm)", () => {
  it("a session established on instance A resolves on instance B", async () => {
    const { store } = createFakeRedis();
    const instanceA = makeCandidateAuth(
      getDb(),
      cacheEnv,
      noMail,
      () => createFakeRedis(store).client,
    );
    const instanceB = makeCandidateAuth(
      getDb(),
      cacheEnv,
      noMail,
      () => createFakeRedis(store).client,
    );

    const email = uniqueEmail();
    const { headers } = await instanceA.api.signUpEmail({
      body: { email, password: "correct horse battery", name: "Shared Candidate" },
      returnHeaders: true,
    });
    // Nothing about the session went to Redis.
    expect([...store.keys()]).toEqual([]);

    const session = await instanceB.api.getSession({
      headers: new Headers({ cookie: cookieFrom(headers) }),
    });
    expect(session?.user.email).toBe(email);
  });
});

describe("a session crosses instances through Postgres (staff realm)", () => {
  it("a staff session established on instance A resolves on instance B", async () => {
    const email = uniqueEmail();
    const password = "staff password 123";
    // Seed the invite-only account through the standard flow (the global
    // instance — same tables).
    const created = await createStaffInvitation(
      getDb(),
      { organizationId },
      { email, role: "member", invitedByPersonId: inviterId },
    );
    const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
      token: created.token,
      name: "Shared Staff",
      password,
    });
    expect(accepted.ok).toBe(true);

    const { store } = createFakeRedis();
    const instanceA = makeStaffAuth(getDb(), cacheEnv, () => createFakeRedis(store).client);
    const instanceB = makeStaffAuth(getDb(), cacheEnv, () => createFakeRedis(store).client);

    const { headers } = await instanceA.api.signInEmail({
      body: { email, password },
      returnHeaders: true,
    });
    expect([...store.keys()]).toEqual([]);

    const session = await instanceB.api.getSession({
      headers: new Headers({ cookie: cookieFrom(headers) }),
    });
    expect(session?.user.email).toBe(email);
  });
});
