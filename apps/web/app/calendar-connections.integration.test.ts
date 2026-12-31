import { randomUUID } from "node:crypto";
import type { ConnectorFetchFn } from "@matchwire/connectors";
import {
  closeDb,
  deletePersonCalendarConnection,
  getDb,
  listPersonCalendarConnectionRows,
  listPersonCalendarConnections,
  organizations,
  personCalendarConnections,
  persons,
  upsertPersonCalendarConnection,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "./auth/candidate-actions.server";
import {
  CALENDAR_STATE_COOKIE,
  calendarStateCookieHeader,
  completeCalendarCallback,
  disconnectCalendarConnection,
  loadCalendarBusyUnion,
  loadCalendarStatus,
} from "./calendar-connections.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { loader as busyLoader } from "./routes/api-availability-busy";
import {
  action as settingsAction,
  loader as settingsLoader,
} from "./routes/api-settings-connections";
import { action as startAction } from "./routes/settings-connections-google-calendar-start";
import { loader as callbackLoader } from "./routes/settings-connections-google-calendar-callback";

function candidateReturn(response: Response): Record<string, string> {
  const url = new URL(response.headers.get("location") ?? "", "https://matchwire.invalid");
  expect(url.pathname).toBe("/");
  const { settings, ...outcome } = Object.fromEntries(url.searchParams);
  expect(settings).toBe("connections");
  expect(url.searchParams.has("realm")).toBe(false);
  return outcome;
}

/**
 * The candidate calendar axis against a real database (ADR-0169, fake fetch —
 * Google is never dialed): dark env keeps every surface refused/hidden, the
 * connect 303 carries the pinned scope + the one-shot state cookie, the
 * callback refuses forged states with zero writes and lands connected rows
 * without leaking tokens into loader data, disconnect deletes with
 * best-effort revoke, and the busy read levels multiple accounts into one
 * union while tolerating per-connection failures.
 */

let t: TestDb;
let previousDbUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // Candidate sign-up requires a seeded organization.
  await t.db.insert(organizations).values({ name: "organization A" });
  vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "test-calendar-client");
  vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET", "test-calendar-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Sign up one candidate; returns their session cookie and personId. */
async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  const cookie = result.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { cookie, personId: person.id };
}

async function runStartAction(cookie: string) {
  const request = new Request("http://localhost/settings/connections/google-calendar/start", {
    method: "POST",
    body: new FormData(),
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await startAction({ request, context, params: {} } as unknown as Parameters<
      typeof startAction
    >[0]);
    return new Response(null);
  });
  return result;
}

async function runCallbackLoader(url: string, headers: Record<string, string>) {
  const request = new Request(url, { headers });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await callbackLoader({ request, context, params: {} } as unknown as Parameters<
      typeof callbackLoader
    >[0]);
    return new Response(null);
  });
  return result;
}

async function runSettingsLoader(cookie: string) {
  const request = new Request("http://localhost/api/settings-connections", {
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await settingsLoader({ request, context, params: {} } as unknown as Parameters<
      typeof settingsLoader
    >[0]);
    return new Response(null);
  });
  return result;
}

async function runSettingsAction(cookie: string, fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const request = new Request("http://localhost/api/settings-connections", {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await settingsAction({ request, context, params: {} } as unknown as Parameters<
      typeof settingsAction
    >[0]);
    return new Response(null);
  });
  return result;
}

async function runBusyLoader(cookie: string, query: string) {
  const request = new Request(`http://localhost/api/availability-busy?${query}`, {
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await busyLoader({ request, context, params: {} } as unknown as Parameters<
      typeof busyLoader
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const connectionCount = async () => (await t.db.select().from(personCalendarConnections)).length;

function isKeyForUrl(candidate: string, url: string) {
  return candidate.endsWith("*") ? url.startsWith(candidate.slice(0, -1)) : url === candidate;
}

/** A minimal scripted ConnectorFetchFn (exact-URL or `*`-prefix keys). */
function fakeFetch(script: Record<string, { status: number; body: unknown } | Error>): {
  impl: ConnectorFetchFn;
  calls: string[];
} {
  const calls: string[] = [];
  const impl: ConnectorFetchFn = async (url) => {
    calls.push(url);
    const key = Object.keys(script).find((candidate) => isKeyForUrl(candidate, url));
    const scripted = key === undefined ? undefined : script[key];
    if (scripted === undefined) throw new Error(`unscripted fetch: ${url}`);
    if (scripted instanceof Error) throw scripted;
    const text = typeof scripted.body === "string" ? scripted.body : JSON.stringify(scripted.body);
    return {
      status: scripted.status,
      headers: { get: () => null },
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return { impl, calls };
}

function fakeIdToken(payload: unknown): string {
  const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${segment({ alg: "RS256" })}.${segment(payload)}.signature`;
}

function seedConnection(
  personId: string,
  overrides: Partial<Parameters<typeof upsertPersonCalendarConnection>[1]> = {},
) {
  return upsertPersonCalendarConnection(getDb(), {
    personId,
    provider: "google_calendar",
    externalAccountId: `sub-${randomUUID()}`,
    accountEmail: "person@gmail.com",
    accessToken: "ya29.secret-access",
    refreshToken: "1//secret-refresh",
    // Comfortably alive so the busy path serves the stored token untouched.
    accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  });
}

const FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

function jsonResponse(status: number, body: unknown) {
  return {
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

describe("dark environment (env pair unset)", () => {
  beforeEach(() => {
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "");
  });

  it("keeps the settings slice unconfigured, refuses start, and 404s the callback", async () => {
    const { cookie } = await candidateSession();
    const loaded = (await runSettingsLoader(cookie)) as {
      calendar: { configured: boolean; connections: unknown[] };
    };
    expect(loaded.calendar).toEqual({ configured: false, connections: [] });

    const startRefused = await thrownBy(() => runStartAction(cookie));
    expect(statusOf(startRefused)).toBe(400);

    const callbackRefused = await thrownBy(() =>
      runCallbackLoader("http://localhost/settings/connections/google-calendar/callback?state=x", {
        cookie,
      }),
    );
    expect(statusOf(callbackRefused)).toBe(404);
    expect(await connectionCount()).toBe(0);
  });

  it("answers the busy read with the honest empty set", async () => {
    const { cookie } = await candidateSession();
    const from = new Date().toISOString();
    const to = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const result = await runBusyLoader(
      cookie,
      `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    );
    expect(result).toEqual({ intervals: [], unread: false, expired: false });
  });
});

describe("connect start", () => {
  it("303s to Google with the pinned scope/prompt and the one-shot state cookie", async () => {
    const { cookie } = await candidateSession();
    const result = await runStartAction(cookie);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin).toBe("https://accounts.google.com");
    expect(location.searchParams.get("client_id")).toBe("test-calendar-client");
    expect(location.searchParams.get("scope")).toBe(
      "openid email https://www.googleapis.com/auth/calendar.freebusy",
    );
    expect(location.searchParams.get("prompt")).toBe("select_account consent");
    expect(location.searchParams.get("access_type")).toBe("offline");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://localhost/settings/connections/google-calendar/callback",
    );
    const state = location.searchParams.get("state") ?? "";
    expect(state).not.toBe("");
    const setCookie = response.headers.getSetCookie().join("; ");
    expect(setCookie).toContain(`${CALENDAR_STATE_COOKIE}=google_calendar:${state}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Max-Age=600");
    // The client secret never rides the URL.
    expect(response.headers.get("location")).not.toContain("test-calendar-secret");
  });
});

describe("callback", () => {
  it("refuses a missing or mismatched state with 400 and zero writes", async () => {
    const { cookie } = await candidateSession();
    for (const cookies of [
      cookie, // no state cookie at all
      `${cookie}; ${CALENDAR_STATE_COOKIE}=google_calendar:other-nonce`, // nonce mismatch
      `${cookie}; ${CALENDAR_STATE_COOKIE}=google_drive:nonce-1`, // wrong provider prefix
    ]) {
      const thrown = await thrownBy(() =>
        runCallbackLoader(
          "http://localhost/settings/connections/google-calendar/callback?state=nonce-1&code=c",
          { cookie: cookies },
        ),
      );
      expect(statusOf(thrown)).toBe(400);
    }
    expect(await connectionCount()).toBe(0);
  });

  it("maps the provider's refusals onto the banner vocabulary without exchanging", async () => {
    const { personId } = await candidateSession();
    const cases: Array<[string, string]> = [
      ["access_denied", "denied"],
      ["admin_policy_enforced", "policy"],
      ["org_internal", "policy"],
      ["temporarily_unavailable", "exchange"],
    ];
    for (const [providerError, banner] of cases) {
      const request = new Request(
        `http://localhost/settings/connections/google-calendar/callback?state=nonce-1&error=${providerError}`,
        { headers: { cookie: calendarStateCookieHeader("nonce-1").split(";")[0] ?? "" } },
      );
      const response = await completeCalendarCallback(personId, request);
      expect(candidateReturn(response)).toEqual({ calendar_error: banner });
      // The one-shot cookie clears on every terminal.
      expect(response.headers.getSetCookie().join(";")).toContain(`${CALENDAR_STATE_COOKIE}=;`);
    }
    expect(await connectionCount()).toBe(0);
  });

  it("completes the exchange, upserts the account row, and lands on the connections tab", async () => {
    const { personId } = await candidateSession();
    const { impl } = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: {
          access_token: "ya29.secret-access",
          refresh_token: "1//secret-refresh",
          expires_in: 3600,
          scope: "openid email https://www.googleapis.com/auth/calendar.freebusy",
          id_token: fakeIdToken({ sub: "google-sub-1", email: "person@gmail.com" }),
        },
      },
    });
    const request = new Request(
      "http://localhost/settings/connections/google-calendar/callback?state=nonce-1&code=code-1",
      { headers: { cookie: calendarStateCookieHeader("nonce-1").split(";")[0] ?? "" } },
    );
    const response = await completeCalendarCallback(personId, request, { fetchImpl: impl });
    expect(candidateReturn(response)).toEqual({ calendar: "connected" });
    const rows = await listPersonCalendarConnectionRows(getDb(), personId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.externalAccountId).toBe("google-sub-1");
    expect(rows[0]?.accountEmail).toBe("person@gmail.com");
    expect(rows[0]?.accessToken).toBe("ya29.secret-access");
  });

  it("refuses a grant that lacks calendar.freebusy with the denied banner and zero writes", async () => {
    const { personId } = await candidateSession();
    const { impl } = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: {
          access_token: "ya29.narrow",
          refresh_token: "1//narrow",
          expires_in: 3600,
          scope: "openid email",
          id_token: fakeIdToken({ sub: "google-sub-1", email: "person@gmail.com" }),
        },
      },
    });
    const request = new Request(
      "http://localhost/settings/connections/google-calendar/callback?state=nonce-1&code=code-1",
      { headers: { cookie: calendarStateCookieHeader("nonce-1").split(";")[0] ?? "" } },
    );
    const response = await completeCalendarCallback(personId, request, { fetchImpl: impl });
    expect(response.status).toBe(302);
    expect(candidateReturn(response)).toEqual({ calendar_error: "denied" });
    expect(response.headers.getSetCookie().join(";")).toContain(`${CALENDAR_STATE_COOKIE}=;`);
    expect(await connectionCount()).toBe(0);
  });

  it("maps an exchange failure to the honest banner redirect with zero writes", async () => {
    const { personId } = await candidateSession();
    const { impl } = fakeFetch({
      "https://oauth2.googleapis.com/token": { status: 500, body: { error: "backend" } },
    });
    const request = new Request(
      "http://localhost/settings/connections/google-calendar/callback?state=nonce-2&code=code-2",
      { headers: { cookie: calendarStateCookieHeader("nonce-2").split(";")[0] ?? "" } },
    );
    const response = await completeCalendarCallback(personId, request, { fetchImpl: impl });
    expect(candidateReturn(response)).toEqual({ calendar_error: "exchange" });
    expect(await connectionCount()).toBe(0);
  });
});

describe("settings wire", () => {
  it("ships the token-free calendar slice — serialized loader data carries no token", async () => {
    const { cookie, personId } = await candidateSession();
    await seedConnection(personId);
    const loaded = (await runSettingsLoader(cookie)) as {
      calendar: { configured: boolean; connections: Array<{ id: string; email: string }> };
    };
    expect(loaded.calendar.configured).toBe(true);
    expect(loaded.calendar.connections).toHaveLength(1);
    expect(loaded.calendar.connections[0]?.email).toBe("person@gmail.com");
    const serialized = JSON.stringify(loaded);
    expect(serialized).not.toContain("secret-access");
    expect(serialized).not.toContain("secret-refresh");
    expect(serialized.toLowerCase()).not.toContain("token");
  });

  it("calendar-disconnect deletes the row with a best-effort revoke", async () => {
    const { cookie, personId } = await candidateSession();
    const row = await seedConnection(personId);
    const result = await runSettingsAction(cookie, {
      _action: "calendar-disconnect",
      id: row.id,
    });
    expect(result).toMatchObject({ ok: true });
    expect(await connectionCount()).toBe(0);

    const garbage = await runSettingsAction(cookie, {
      _action: "calendar-disconnect",
      id: "not-a-uuid",
    });
    expect(statusOf(garbage)).toBe(400);
  });

  it("revokes upstream with the refresh token; a revoke failure still deletes", async () => {
    const { personId } = await candidateSession();
    const first = await seedConnection(personId);
    const revoked = fakeFetch({
      "https://oauth2.googleapis.com/revoke": { status: 200, body: "" },
    });
    expect(
      await disconnectCalendarConnection(personId, first.id, { fetchImpl: revoked.impl }),
    ).toBe(true);
    expect(revoked.calls).toEqual(["https://oauth2.googleapis.com/revoke"]);

    const second = await seedConnection(personId, { externalAccountId: "sub-second" });
    const failing = fakeFetch({
      "https://oauth2.googleapis.com/revoke": new Error("ECONNRESET"),
    });
    expect(
      await disconnectCalendarConnection(personId, second.id, { fetchImpl: failing.impl }),
    ).toBe(true);
    expect(await connectionCount()).toBe(0);

    // Nothing connected → false, no network.
    const idle = fakeFetch({});
    expect(await disconnectCalendarConnection(personId, second.id, { fetchImpl: idle.impl })).toBe(
      false,
    );
    expect(idle.calls).toEqual([]);
  });
});

describe("busy union", () => {
  it("levels two accounts' answers into one union of overlapping/touching ranges", async () => {
    const { personId } = await candidateSession();
    await seedConnection(personId, {
      externalAccountId: "sub-a",
      accessToken: "ya29.token-a",
    });
    await seedConnection(personId, {
      externalAccountId: "sub-b",
      accessToken: "ya29.token-b",
    });
    const answers = new Map<string, unknown>([
      [
        "ya29.token-a",
        {
          calendars: {
            primary: {
              busy: [
                // clock-free: scripted freebusy responses and their expected union never use the real clock
                { start: "2099-01-05T09:00:00Z", end: "2099-01-05T10:00:00Z" },
                // clock-free: scripted freebusy responses and their expected union never use the real clock
                { start: "2099-01-05T13:00:00Z", end: "2099-01-05T14:00:00Z" },
              ],
            },
          },
        },
      ],
      [
        "ya29.token-b",
        {
          calendars: {
            primary: {
              busy: [
                // Overlaps a's first range and touches its second — one band.
                // clock-free: scripted freebusy responses and their expected union never use the real clock
                { start: "2099-01-05T09:30:00Z", end: "2099-01-05T13:00:00Z" },
                // clock-free: scripted freebusy responses and their expected union never use the real clock
                { start: "2099-01-06T09:00:00Z", end: "2099-01-06T09:30:00Z" },
              ],
            },
          },
        },
      ],
    ]);
    const impl: ConnectorFetchFn = async (url, init) => {
      expect(url).toBe(FREEBUSY_URL);
      const bearer = init.headers.authorization?.replace("Bearer ", "") ?? "";
      const body = answers.get(bearer);
      if (body === undefined) throw new Error(`unscripted bearer: ${bearer}`);
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(body),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const union = await loadCalendarBusyUnion(
      personId,
      // clock-free: scripted freebusy responses and their expected union never use the real clock
      { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-07T00:00:00Z") },
      { fetchImpl: impl },
    );
    // The whole answer, key set included: nothing names a connection, an account or a grant.
    expect(union).toEqual({
      intervals: [
        // clock-free: scripted freebusy responses and their expected union never use the real clock
        { start: "2099-01-05T09:00:00.000Z", end: "2099-01-05T14:00:00.000Z" },
        // clock-free: scripted freebusy responses and their expected union never use the real clock
        { start: "2099-01-06T09:00:00.000Z", end: "2099-01-06T09:30:00.000Z" },
      ],
      unread: false,
      expired: false,
    });
  });

  it("skips invalid connections without dialing them, and says one is expired beside the live union", async () => {
    const { personId } = await candidateSession();
    const dead = await seedConnection(personId, {
      externalAccountId: "sub-dead",
      accessToken: "ya29.dead",
    });
    await t.db
      .update(personCalendarConnections)
      .set({ invalidAt: new Date() })
      .where(eq(personCalendarConnections.id, dead.id));
    await seedConnection(personId, { externalAccountId: "sub-live", accessToken: "ya29.live" });
    const { impl, calls } = fakeFetch({
      [FREEBUSY_URL]: {
        status: 200,
        body: {
          calendars: {
            // clock-free: scripted freebusy responses and their expected union never use the real clock
            primary: { busy: [{ start: "2099-01-05T09:00:00Z", end: "2099-01-05T10:00:00Z" }] },
          },
        },
      },
    });
    const union = await loadCalendarBusyUnion(
      personId,
      // clock-free: scripted freebusy responses and their expected union never use the real clock
      { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-06T00:00:00Z") },
      { fetchImpl: impl },
    );
    expect(union.intervals).toHaveLength(1);
    expect(union).toMatchObject({ unread: false, expired: true });
    expect(calls).toHaveLength(1);
  });

  it("says a person whose only connection has expired is expired, with no network", async () => {
    const { personId } = await candidateSession();
    const dead = await seedConnection(personId, { externalAccountId: "sub-dead" });
    await t.db
      .update(personCalendarConnections)
      .set({ invalidAt: new Date() })
      .where(eq(personCalendarConnections.id, dead.id));
    const { impl, calls } = fakeFetch({});
    const union = await loadCalendarBusyUnion(
      personId,
      // clock-free: scripted freebusy responses and their expected union never use the real clock
      { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-06T00:00:00Z") },
      { fetchImpl: impl },
    );
    expect(union).toEqual({ intervals: [], unread: false, expired: true });
    expect(calls).toEqual([]);
    expect(await loadCalendarStatus(personId)).toEqual({
      configured: true,
      live: false,
      expired: true,
    });
    await seedConnection(personId, { externalAccountId: "sub-live" });
    expect(await loadCalendarStatus(personId)).toEqual({
      configured: true,
      live: true,
      expired: true,
    });
  });

  it.each([
    { failure: "a 503", stage: "freebusy", answer: () => jsonResponse(503, { error: "backend" }) },
    {
      failure: "a 403",
      stage: "freebusy",
      answer: () => jsonResponse(403, { error: { code: 403 } }),
    },
    {
      failure: "an unreachable Google",
      stage: "freebusy",
      answer: () => {
        throw new TypeError("fetch failed");
      },
    },
    { failure: "a failed refresh", stage: "token", answer: () => jsonResponse(503, {}) },
  ] as const)(
    "answers the week unread when a live connection meets $failure, marks nothing, and keeps the other's events",
    async ({ stage, answer }) => {
      const { personId } = await candidateSession();
      await seedConnection(personId, { externalAccountId: "sub-ok", accessToken: "ya29.ok" });
      await seedConnection(personId, {
        externalAccountId: "sub-failing",
        accessToken: "ya29.failing",
        // The refresh arm reaches the token endpoint only for an expired token.
        ...(stage === "token" ? { accessTokenExpiresAt: new Date(Date.now() - 1_000) } : {}),
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const impl: ConnectorFetchFn = async (url, init) => {
        const bearer = init.headers.authorization ?? "";
        if (url === TOKEN_URL || bearer.includes("ya29.failing")) return answer();
        return jsonResponse(200, {
          calendars: {
            // clock-free: scripted freebusy responses and their expected union never use the real clock
            primary: { busy: [{ start: "2099-01-05T09:00:00Z", end: "2099-01-05T10:00:00Z" }] },
          },
        });
      };
      try {
        const union = await loadCalendarBusyUnion(
          personId,
          // clock-free: scripted freebusy responses and their expected union never use the real clock
          { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-06T00:00:00Z") },
          { fetchImpl: impl },
        );
        expect(union).toMatchObject({ unread: true, expired: false });
        expect(union.intervals).toHaveLength(1);
        const views = await listPersonCalendarConnections(getDb(), personId);
        expect(views.filter((view) => view.invalid)).toHaveLength(0);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("says expired when a stale token's refresh is refused as revoked, marks that row, and keeps the other's events", async () => {
    const { personId } = await candidateSession();
    await seedConnection(personId, { externalAccountId: "sub-ok", accessToken: "ya29.ok" });
    const revoked = await seedConnection(personId, {
      externalAccountId: "sub-revoked",
      accessToken: "ya29.stale",
      accessTokenExpiresAt: new Date(Date.now() - 1_000),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dialed: string[] = [];
    const impl: ConnectorFetchFn = async (url, init) => {
      const bearer = init.headers.authorization ?? "";
      dialed.push(url === TOKEN_URL ? "token" : bearer.includes("ya29.ok") ? "ok" : "other");
      if (url === TOKEN_URL) return jsonResponse(400, { error: "invalid_grant" });
      return jsonResponse(200, {
        calendars: {
          // clock-free: scripted freebusy responses and their expected union never use the real clock
          primary: { busy: [{ start: "2099-01-05T09:00:00Z", end: "2099-01-05T10:00:00Z" }] },
        },
      });
    };
    try {
      const union = await loadCalendarBusyUnion(
        personId,
        // clock-free: scripted freebusy responses and their expected union never use the real clock
        { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-06T00:00:00Z") },
        { fetchImpl: impl },
      );
      expect(union).toMatchObject({ unread: false, expired: true });
      expect(union.intervals).toHaveLength(1);
      expect(dialed.sort()).toEqual(["ok", "token"]);
      const views = await listPersonCalendarConnections(getDb(), personId);
      expect(views.filter((view) => view.invalid).map((view) => view.id)).toEqual([revoked.id]);
    } finally {
      warn.mockRestore();
    }
  });

  it("retries a 401 once with a forced refresh and never marks a recovered grant", async () => {
    const { personId } = await candidateSession();
    await seedConnection(personId, { externalAccountId: "sub-stale", accessToken: "ya29.stale" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const urls: string[] = [];
    const impl: ConnectorFetchFn = async (url, init) => {
      urls.push(url);
      if (url === TOKEN_URL) {
        return jsonResponse(200, { access_token: "ya29.rotated", expires_in: 3600 });
      }
      const bearer = init.headers.authorization ?? "";
      if (bearer.includes("ya29.stale")) {
        return jsonResponse(401, { error: { code: 401, message: "Invalid Credentials" } });
      }
      return jsonResponse(200, {
        calendars: {
          // clock-free: scripted freebusy responses and their expected union never use the real clock
          primary: { busy: [{ start: "2099-01-05T09:00:00Z", end: "2099-01-05T10:00:00Z" }] },
        },
      });
    };
    try {
      const union = await loadCalendarBusyUnion(
        personId,
        // clock-free: scripted freebusy responses and their expected union never use the real clock
        { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-06T00:00:00Z") },
        { fetchImpl: impl },
      );
      expect(union).toMatchObject({ unread: false, expired: false });
      expect(union.intervals).toHaveLength(1);
      expect(urls).toEqual([FREEBUSY_URL, TOKEN_URL, FREEBUSY_URL]);
      const views = await listPersonCalendarConnections(getDb(), personId);
      expect(views.filter((view) => view.invalid)).toHaveLength(0);
      // The refusal is diagnosable: status + provider reason reach the log.
      expect(warn.mock.calls.some((call) => call.join(" ").includes("401"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("marks a connection only on a terminal 401 (post-refresh), says it expired, and still answers with the rest", async () => {
    const { personId } = await candidateSession();
    await seedConnection(personId, { externalAccountId: "sub-ok", accessToken: "ya29.ok" });
    const refused = await seedConnection(personId, {
      externalAccountId: "sub-refused",
      accessToken: "ya29.refused",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const impl: ConnectorFetchFn = async (url, init) => {
      if (url === TOKEN_URL) {
        return jsonResponse(200, { access_token: "ya29.refused-again", expires_in: 3600 });
      }
      const bearer = init.headers.authorization ?? "";
      if (bearer.includes("ya29.refused")) {
        return jsonResponse(401, { error: { code: 401, message: "Invalid Credentials" } });
      }
      return jsonResponse(200, {
        calendars: {
          // clock-free: scripted freebusy responses and their expected union never use the real clock
          primary: { busy: [{ start: "2099-01-05T09:00:00Z", end: "2099-01-05T10:00:00Z" }] },
        },
      });
    };
    try {
      const union = await loadCalendarBusyUnion(
        personId,
        // clock-free: scripted freebusy responses and their expected union never use the real clock
        { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-06T00:00:00Z") },
        { fetchImpl: impl },
      );
      expect(union).toMatchObject({ unread: false, expired: true });
      expect(union.intervals).toHaveLength(1);
      const serialized = JSON.stringify(union);
      for (const named of [refused.id, "person@gmail.com", "ya29", "secret"]) {
        expect(serialized).not.toContain(named);
      }
      const views = await listPersonCalendarConnections(getDb(), personId);
      expect(views.find((view) => view.id === refused.id)?.invalid).toBe(true);
      expect(views.filter((view) => view.invalid)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("never marks on 403 even after a refresh — the grant lives, and the week is answered unread", async () => {
    const { personId } = await candidateSession();
    await seedConnection(personId, { externalAccountId: "sub-ok", accessToken: "ya29.ok" });
    const forbidden = await seedConnection(personId, {
      externalAccountId: "sub-forbidden",
      accessToken: "ya29.denied",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const impl: ConnectorFetchFn = async (url, init) => {
      if (url === TOKEN_URL) {
        return jsonResponse(200, { access_token: "ya29.denied", expires_in: 3600 });
      }
      const bearer = init.headers.authorization ?? "";
      if (bearer.includes("ya29.denied")) {
        return jsonResponse(403, {
          error: { code: 403, status: "PERMISSION_DENIED", message: "quota or policy" },
        });
      }
      return jsonResponse(200, {
        calendars: {
          // clock-free: scripted freebusy responses and their expected union never use the real clock
          primary: { busy: [{ start: "2099-01-05T09:00:00Z", end: "2099-01-05T10:00:00Z" }] },
        },
      });
    };
    try {
      const union = await loadCalendarBusyUnion(
        personId,
        // clock-free: scripted freebusy responses and their expected union never use the real clock
        { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-06T00:00:00Z") },
        { fetchImpl: impl },
      );
      expect(union).toMatchObject({ unread: true, expired: false });
      expect(union.intervals).toHaveLength(1);
      const views = await listPersonCalendarConnections(getDb(), personId);
      expect(views.find((view) => view.id === forbidden.id)?.invalid).toBe(false);
      expect(views.filter((view) => view.invalid)).toHaveLength(0);
      // The provider's reason is diagnosable from the log line.
      expect(warn.mock.calls.some((call) => call.join(" ").includes("PERMISSION_DENIED"))).toBe(
        true,
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("busy read while the connection is replaced under it", () => {
  const OLD = { accessToken: "fake-old-access", refreshToken: "fake-old-refresh" };
  const NEW = { accessToken: "fake-new-access", refreshToken: "fake-new-refresh" };
  const MINTED_FROM_OLD = "fake-minted-from-old";
  const account = { externalAccountId: "sub-reconnected" };
  // clock-free: scripted freebusy responses and their expected union never use the real clock
  const window = { from: new Date("2099-01-05T00:00:00Z"), to: new Date("2099-01-06T00:00:00Z") };

  /**
   * Google answering by the credential it is shown; `land` (a same-account
   * reconnect, or a disconnect) finishes while the first `hold` request is
   * still out — the order is pinned, nothing is timed.
   */
  function googleHolding(
    hold: "token" | "freebusy",
    land: () => Promise<unknown>,
    oldRefresh: "answered" | "refused",
  ) {
    const bearers: string[] = [];
    let held = false;
    const impl: ConnectorFetchFn = async (url, init) => {
      if (!held && hold === (url === TOKEN_URL ? "token" : "freebusy")) {
        held = true;
        await land();
      }
      if (url === TOKEN_URL) {
        return oldRefresh === "refused"
          ? jsonResponse(400, { error: "invalid_grant" })
          : jsonResponse(200, { access_token: MINTED_FROM_OLD, expires_in: 3600 });
      }
      const bearer = (init.headers.authorization ?? "").replace("Bearer ", "");
      bearers.push(bearer);
      if (bearer !== NEW.accessToken) return jsonResponse(401, { error: { code: 401 } });
      // clock-free: the reader only counts scripted freebusy responses
      const busy = [{ start: "2099-01-05T09:00:00Z", end: "2099-01-05T10:00:00Z" }];
      return jsonResponse(200, { calendars: { primary: { busy } } });
    };
    return { impl, bearers };
  }

  /** Run one read with the console captured: nothing it prints may carry a token. */
  async function readBusy(personId: string, impl: ConnectorFetchFn) {
    const spies = (["info", "warn"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    try {
      const union = await loadCalendarBusyUnion(personId, window, { fetchImpl: impl });
      const printed = spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join("\n");
      for (const secret of [...Object.values(OLD), ...Object.values(NEW), MINTED_FROM_OLD]) {
        expect(printed).not.toContain(secret);
      }
      return { union, printed };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  it.each([
    { hold: "token", oldRefresh: "answered", asked: [NEW.accessToken] },
    { hold: "token", oldRefresh: "refused", asked: [NEW.accessToken] },
    { hold: "freebusy", oldRefresh: "answered", asked: [OLD.accessToken, NEW.accessToken] },
    { hold: "freebusy", oldRefresh: "refused", asked: [OLD.accessToken, NEW.accessToken] },
  ] as const)(
    "a reconnect landing while the old grant's $hold request is out ($oldRefresh refresh) is neither overwritten nor marked",
    async ({ hold, oldRefresh, asked }) => {
      const { personId } = await candidateSession();
      const expiry = hold === "token" ? { accessTokenExpiresAt: new Date(Date.now() - 1_000) } : {};
      const old = await seedConnection(personId, { ...account, ...OLD, ...expiry });
      const google = googleHolding(
        hold,
        () => seedConnection(personId, { ...account, ...NEW }),
        oldRefresh,
      );
      const { union, printed } = await readBusy(personId, google.impl);
      const rows = await listPersonCalendarConnectionRows(getDb(), personId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: old.id, ...NEW, invalidAt: null });
      expect(union).toMatchObject({ unread: false, expired: false });
      expect(union.intervals).toHaveLength(1);
      expect(google.bearers).toEqual(asked);
      expect(printed).toContain(`the connection was replaced (connection ${old.id})`);
    },
  );

  it("a disconnect landing during the refresh answers as no connection; the minted token is never used", async () => {
    const { personId } = await candidateSession();
    const old = await seedConnection(personId, {
      ...account,
      ...OLD,
      accessTokenExpiresAt: new Date(Date.now() - 1_000),
    });
    const google = googleHolding(
      "token",
      () => deletePersonCalendarConnection(getDb(), { personId, connectionId: old.id }),
      "answered",
    );
    expect((await readBusy(personId, google.impl)).union).toEqual({
      intervals: [],
      unread: false,
      expired: false,
    });
    expect(google.bearers).toEqual([]);
  });
});

describe("busy route window validation", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  it("refuses reversed, oversized, and malformed windows with a typed 400", async () => {
    const { cookie } = await candidateSession();
    const now = Date.now();
    const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
    const cases = [
      `from=${iso(now + DAY_MS)}&to=${iso(now)}`, // reversed
      `from=${iso(now)}&to=${iso(now + 15 * DAY_MS)}`, // over the 14-day span
      "from=garbage&to=also-garbage", // not instants at all
      `from=${iso(now)}`, // missing an end
    ];
    for (const query of cases) {
      const thrown = await thrownBy(() => runBusyLoader(cookie, query));
      expect(statusOf(thrown)).toBe(400);
    }
  });

  it("degrades an out-of-horizon window to nothing shown — the overlay never refuses the page", async () => {
    const { cookie } = await candidateSession();
    const now = Date.now();
    const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
    const cases = [
      `from=${iso(now - 9 * DAY_MS)}&to=${iso(now)}`, // beyond the past horizon
      `from=${iso(now + 90 * DAY_MS)}&to=${iso(now + 93 * DAY_MS)}`, // beyond the future horizon
    ];
    for (const query of cases) {
      expect(await runBusyLoader(cookie, query)).toEqual({
        intervals: [],
        unread: false,
        expired: false,
      });
    }
  });

  it("answers zero connections with the honest empty set, no network", async () => {
    const { cookie } = await candidateSession();
    const now = Date.now();
    const query = `from=${encodeURIComponent(new Date(now).toISOString())}&to=${encodeURIComponent(
      new Date(now + 7 * DAY_MS).toISOString(),
    )}`;
    expect(await runBusyLoader(cookie, query)).toEqual({
      intervals: [],
      unread: false,
      expired: false,
    });
  });
});
