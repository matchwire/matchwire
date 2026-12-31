import { randomUUID } from "node:crypto";
import type { ConnectorFetchFn } from "@matchwire/connectors";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  listPersonCalendarConnectionRows,
  organizations,
  personCalendarConnections,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "./auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "./auth/staff-actions.server";
import {
  CALENDAR_STATE_COOKIE,
  calendarStateCookieHeader,
  completeCalendarCallback,
  STAFF_CALENDAR_STATE_COOKIE,
} from "./calendar-connections.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { loader as busyLoader } from "./routes/api-org-availability-busy";
import { loader as callbackLoader } from "./routes/org-settings-connections-google-calendar-callback";
import { action as startAction } from "./routes/org-settings-connections-google-calendar-start";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousDbUrl: string | undefined;
let organizationId: string;
let inviterId: string;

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
  vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "test-calendar-client");
  vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET", "test-calendar-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their cookie + personId. */
async function staffSession(
  role: OrgMemberRole = "member",
): Promise<{ cookie: string; personId: string }> {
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
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after acceptance");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

/** Sign up one candidate — the cross-realm refusal probe. */
async function candidateCookie(): Promise<string> {
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email: `cand-${randomUUID()}@example.com`,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return cookieOf(result.headers);
}

const START_URL = "http://localhost/org/settings/connections/google-calendar/start";
const CALLBACK_URL = "http://localhost/org/settings/connections/google-calendar/callback";

async function runStartAction(cookie?: string) {
  const request = new Request(START_URL, {
    method: "POST",
    body: new FormData(),
    headers: cookie === undefined ? {} : { cookie },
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

async function runCallbackLoader(url: string, cookie: string) {
  const request = new Request(url, { headers: { cookie } });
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

async function runBusyLoader(cookie: string, query: string) {
  const request = new Request(`http://localhost/api/org-availability-busy?${query}`, {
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

function isScriptedUrl(candidate: string, url: string) {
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
    const key = Object.keys(script).find((candidate) => isScriptedUrl(candidate, url));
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

const TOKEN_URL = "https://oauth2.googleapis.com/token";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("the full-staff gate", () => {
  it("redirects an unauthenticated start to /org/signin", async () => {
    const thrown = await thrownBy(() => runStartAction());
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toContain("/org/signin");
  });

  it("refuses the evaluator with the typed 403 on start, callback, and busy", async () => {
    const { cookie } = await staffSession("evaluator");
    expect(statusOf(await thrownBy(() => runStartAction(cookie)))).toBe(403);
    expect(
      statusOf(await thrownBy(() => runCallbackLoader(`${CALLBACK_URL}?state=x`, cookie))),
    ).toBe(403);
    expect(statusOf(await thrownBy(() => runBusyLoader(cookie, "from=x&to=y")))).toBe(403);
    expect(await connectionCount()).toBe(0);
  });

  it("refuses a candidate session on the busy resource — the staff gate, not the candidate one", async () => {
    const cookie = await candidateCookie();
    const thrown = await thrownBy(() => runBusyLoader(cookie, "from=x&to=y"));
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("location")).toContain("/org/signin");
  });
});

describe("dark environment (env pair unset)", () => {
  beforeEach(() => {
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "");
  });

  it("refuses start with 400 and 404s the callback", async () => {
    const { cookie } = await staffSession();
    expect(statusOf(await thrownBy(() => runStartAction(cookie)))).toBe(400);
    expect(
      statusOf(await thrownBy(() => runCallbackLoader(`${CALLBACK_URL}?state=x`, cookie))),
    ).toBe(404);
    expect(await connectionCount()).toBe(0);
  });

  it("answers the busy read with the honest empty set under the window contract", async () => {
    const { cookie } = await staffSession();
    const from = new Date().toISOString();
    const to = new Date(Date.now() + DAY_MS).toISOString();
    const result = await runBusyLoader(
      cookie,
      `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    );
    expect(result).toEqual({ intervals: [], unread: false, expired: false });
  });
});

describe("connect start", () => {
  it("303s to the exact authorize URL — staff callback redirect_uri, freebusy-only scope — and sets the staff state cookie", async () => {
    const { cookie } = await staffSession();
    const result = await runStartAction(cookie);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(303);
    const location = response.headers.get("location") ?? "";
    const state = new URL(location).searchParams.get("state") ?? "";
    expect(state).not.toBe("");
    // The full-string pin: every parameter, in the builder's order.
    const expected = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    expected.searchParams.set("client_id", "test-calendar-client");
    expected.searchParams.set(
      "redirect_uri",
      "http://localhost/org/settings/connections/google-calendar/callback",
    );
    expected.searchParams.set("response_type", "code");
    expected.searchParams.set(
      "scope",
      "openid email https://www.googleapis.com/auth/calendar.freebusy",
    );
    expected.searchParams.set("access_type", "offline");
    expected.searchParams.set("prompt", "select_account consent");
    expected.searchParams.set("state", state);
    expect(location).toBe(expected.href);
    const setCookie = response.headers.getSetCookie().join("; ");
    expect(setCookie).toContain(`${STAFF_CALENDAR_STATE_COOKIE}=google_calendar:${state}`);
    expect(setCookie).toContain("HttpOnly");
    // The client secret never rides the URL.
    expect(location).not.toContain("test-calendar-secret");
  });
});

describe("callback", () => {
  it("refuses a missing or mismatched state with 400, clears the staff cookie, and writes nothing", async () => {
    const { cookie } = await staffSession();
    for (const cookies of [
      cookie, // no state cookie at all
      `${cookie}; ${STAFF_CALENDAR_STATE_COOKIE}=google_calendar:other-nonce`, // nonce mismatch
      `${cookie}; ${CALENDAR_STATE_COOKIE}=google_calendar:nonce-1`, // the CANDIDATE cookie never satisfies the staff flow
    ]) {
      const thrown = await thrownBy(() =>
        runCallbackLoader(`${CALLBACK_URL}?state=nonce-1&code=c`, cookies),
      );
      expect(statusOf(thrown)).toBe(400);
      const headers = (thrown as { init?: { headers?: Record<string, string> } }).init?.headers;
      expect(headers?.["Set-Cookie"]).toContain(`${STAFF_CALENDAR_STATE_COOKIE}=;`);
    }
    expect(await connectionCount()).toBe(0);
  });

  it("maps the provider's refusals onto the banner vocabulary and lands on the connections tab", async () => {
    const { cookie } = await staffSession();
    const cases: Array<[string, string]> = [
      ["access_denied", "denied"],
      ["admin_policy_enforced", "policy"],
      ["org_internal", "policy"],
      ["temporarily_unavailable", "exchange"],
    ];
    for (const [providerError, banner] of cases) {
      const stateCookie = calendarStateCookieHeader("nonce-1", "staff").split(";")[0] ?? "";
      const response = (await runCallbackLoader(
        `${CALLBACK_URL}?state=nonce-1&error=${providerError}`,
        `${cookie}; ${stateCookie}`,
      )) as Response;
      expect(response.headers.get("location")).toBe(
        `/org?settings=connections&calendar_error=${banner}`,
      );
      // The one-shot cookie clears on every terminal.
      expect(response.headers.getSetCookie().join(";")).toContain(
        `${STAFF_CALENDAR_STATE_COOKIE}=;`,
      );
    }
    expect(await connectionCount()).toBe(0);
  });

  it("completes the exchange, upserts the staff person's own row, and lands connected", async () => {
    const { personId } = await staffSession();
    const { impl } = fakeFetch({
      [TOKEN_URL]: {
        status: 200,
        body: {
          access_token: "ya29.secret-access",
          refresh_token: "1//secret-refresh",
          expires_in: 3600,
          scope: "openid email https://www.googleapis.com/auth/calendar.freebusy",
          id_token: fakeIdToken({ sub: "google-sub-staff", email: "staff@gmail.com" }),
        },
      },
    });
    const request = new Request(`${CALLBACK_URL}?state=nonce-1&code=code-1`, {
      headers: { cookie: calendarStateCookieHeader("nonce-1", "staff").split(";")[0] ?? "" },
    });
    const response = await completeCalendarCallback(
      personId,
      request,
      { fetchImpl: impl },
      "staff",
    );
    expect(response.headers.get("location")).toBe("/org?settings=connections&calendar=connected");
    const rows = await listPersonCalendarConnectionRows(getDb(), personId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.externalAccountId).toBe("google-sub-staff");
    expect(rows[0]?.accountEmail).toBe("staff@gmail.com");
  });

  it("refuses a grant that lacks calendar.freebusy on the staff realm too — denied banner, staff cookie cleared, zero writes", async () => {
    const { personId } = await staffSession();
    const { impl } = fakeFetch({
      [TOKEN_URL]: {
        status: 200,
        body: {
          access_token: "ya29.narrow",
          refresh_token: "1//narrow",
          expires_in: 3600,
          scope: "openid email",
          id_token: fakeIdToken({ sub: "google-sub-staff", email: "staff@gmail.com" }),
        },
      },
    });
    const request = new Request(`${CALLBACK_URL}?state=nonce-1&code=code-1`, {
      headers: { cookie: calendarStateCookieHeader("nonce-1", "staff").split(";")[0] ?? "" },
    });
    const response = await completeCalendarCallback(
      personId,
      request,
      { fetchImpl: impl },
      "staff",
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/org?settings=connections&calendar_error=denied",
    );
    expect(response.headers.getSetCookie().join(";")).toContain(`${STAFF_CALENDAR_STATE_COOKIE}=;`);
    expect(await connectionCount()).toBe(0);
  });
});

describe("busy resource", () => {
  it("refuses reversed, oversized, and malformed windows with the typed 400", async () => {
    const { cookie } = await staffSession();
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
      expect((thrown as { data?: unknown }).data).toEqual({ error: "invalid_window" });
    }
  });

  it("degrades an out-of-horizon window to nothing shown; zero connections answer empty", async () => {
    const { cookie } = await staffSession();
    const now = Date.now();
    const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
    for (const query of [
      `from=${iso(now - 9 * DAY_MS)}&to=${iso(now)}`, // beyond the past horizon
      `from=${iso(now + 90 * DAY_MS)}&to=${iso(now + 93 * DAY_MS)}`, // beyond the future horizon
      `from=${iso(now)}&to=${iso(now + 7 * DAY_MS)}`, // in-horizon, but no connections
    ]) {
      expect(await runBusyLoader(cookie, query)).toEqual({
        intervals: [],
        unread: false,
        expired: false,
      });
    }
  });
});
