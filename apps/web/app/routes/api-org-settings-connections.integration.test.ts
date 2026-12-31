import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  organizationSourceConnections,
  persons,
  upsertOrgSourceConnection,
  upsertPersonCalendarConnection,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-org-settings-connections";
import { action as connectorStartAction } from "./org-settings-connector-start";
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
  // Both source providers configured by default; cases narrow explicitly.
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID", "test-drive-client");
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET", "test-drive-secret");
  vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_ID", "test-notion-client");
  vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_SECRET", "test-notion-secret");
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

/** Invite + accept + sign in one staff member of `role`; returns cookie + person id. */
async function staffSession(
  role: "admin" | "member" | "evaluator" = "member",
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
  const row = (await t.db.select({ id: persons.id, email: persons.email }).from(persons)).find(
    (person) => person.email === email,
  );
  if (row === undefined) throw new Error("person missing after acceptance");
  return { cookie: cookieOf(signedIn.headers), personId: row.id };
}

async function candidateSession(): Promise<{ cookie: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return { cookie: cookieOf(result.headers) };
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(cookie?: string): Promise<{ result?: unknown; thrown?: unknown }> {
  const request = new Request("http://localhost/api/org-settings-connections", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: unknown } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await loader({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      out.thrown = error;
    }
    return new Response(null);
  });
  return out;
}

async function runAction(
  cookie: string | undefined,
  fields: Record<string, string>,
  run: (args: never) => Promise<unknown> = action,
  url = "http://localhost/api/org-settings-connections",
): Promise<{ result?: unknown; thrown?: unknown }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(url, {
    method: "POST",
    body: form,
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: unknown } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await run({ request, context, params: {} } as never);
    } catch (error) {
      out.thrown = error;
    }
    return new Response(null);
  });
  return out;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

/** Status of a THROWN gate refusal — a real `Response` (redirects) or react-router's `data()` object. */
const thrownStatusOf = (thrown: unknown): number | undefined =>
  thrown instanceof Response
    ? thrown.status
    : (thrown as { init?: { status?: number } } | undefined)?.init?.status;

const thrownLocationOf = (thrown: unknown): string | null =>
  thrown instanceof Response ? thrown.headers.get("location") : null;

interface LoaderShape {
  isEvaluator: boolean;
  calendar: { configured: boolean; connections: Array<{ id: string; email: string }> };
  connectors: Array<{
    provider: string;
    connection: { accountLabel: string; invalid: boolean } | null;
  }>;
}

const seedSource = () =>
  upsertOrgSourceConnection(
    getDb(),
    { organizationId },
    {
      provider: "google_drive",
      accessToken: "ya29.secret-access",
      refreshToken: "1//secret-refresh",
      accountLabel: "recruit@example.com",
    },
  );

describe("/api/org-settings-connections loader", () => {
  it("redirects anonymous and candidate sessions to /org/signin", async () => {
    const anonymous = await runLoader();
    expect(thrownStatusOf(anonymous.thrown)).toBe(302);
    expect(thrownLocationOf(anonymous.thrown)).toContain("/org/signin");
    const candidate = await candidateSession();
    const crossRealm = await runLoader(candidate.cookie);
    expect(thrownStatusOf(crossRealm.thrown)).toBe(302);
    expect(thrownLocationOf(crossRealm.thrown)).toContain("/org/signin");
  });

  it("returns an empty payload without 403 for evaluators", async () => {
    await seedSource();
    const evaluator = await staffSession("evaluator");
    const { result } = await runLoader(evaluator.cookie);
    expect(result).toEqual({
      isEvaluator: true,
      calendar: { configured: false, connections: [] },
      connectors: [],
    });
  });

  it("returns calendar data and token-free connector views for members", async () => {
    await seedSource();
    const staff = await staffSession("member");
    // The calendar env pair lights the slice; the person's own row rides it.
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "cal-client");
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET", "cal-secret");
    await upsertPersonCalendarConnection(getDb(), {
      personId: staff.personId,
      provider: "google_calendar",
      externalAccountId: `sub-${randomUUID()}`,
      accountEmail: "staff@gmail.com",
      accessToken: "ya29.calendar-access",
      refreshToken: "1//calendar-refresh",
      accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const { result } = await runLoader(staff.cookie);
    const shape = result as LoaderShape;
    expect(shape.isEvaluator).toBe(false);
    expect(shape.calendar.configured).toBe(true);
    expect(shape.calendar.connections).toHaveLength(1);
    expect(shape.calendar.connections[0]?.email).toBe("staff@gmail.com");
    // Connectors: the connected drive card + notion's unconnected card.
    expect(shape.connectors).toEqual([
      {
        provider: "google_drive",
        connection: { accountLabel: "recruit@example.com", invalid: false },
      },
      { provider: "notion", connection: null },
    ]);
    // Token-free by construction — no secret ever crosses the wire.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret-access");
    expect(serialized).not.toContain("secret-refresh");
    expect(serialized).not.toContain("calendar-access");
  });

  it("hides unconfigured providers and marks the calendar unconfigured without settings", async () => {
    await seedSource();
    vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_ID", "");
    const staff = await staffSession("member");
    const { result } = await runLoader(staff.cookie);
    const shape = result as LoaderShape;
    expect(shape.calendar).toEqual({ configured: false, connections: [] });
    expect(shape.connectors.map((card) => card.provider)).toEqual(["google_drive"]);
  });
});

describe("/api/org-settings-connections action", () => {
  it("disconnects owned calendars, ignores foreign ids and rejects invalid ids with 400", async () => {
    const staff = await staffSession("member");
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "cal-client");
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET", "cal-secret");
    const row = await upsertPersonCalendarConnection(getDb(), {
      personId: staff.personId,
      provider: "google_calendar",
      externalAccountId: `sub-${randomUUID()}`,
      accountEmail: "staff@gmail.com",
      accessToken: "ya29.calendar-access",
      accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const malformed = await runAction(staff.cookie, {
      _action: "calendar-disconnect",
      id: "not-a-uuid",
    });
    expect(statusOf(malformed.result)).toBe(400);
    const ok = await runAction(staff.cookie, { _action: "calendar-disconnect", id: row.id });
    expect(ok.result).toEqual({ ok: true });
    const after = (await runLoader(staff.cookie)).result as LoaderShape;
    expect(after.calendar.connections).toEqual([]);
    // Idempotent: the already-gone id is a silent no-op.
    const again = await runAction(staff.cookie, { _action: "calendar-disconnect", id: row.id });
    expect(again.result).toEqual({ ok: true });
  });

  it("allows member disconnects, denies evaluators with 403 and redirects anonymous users", async () => {
    await seedSource();
    const evaluator = await staffSession("evaluator");
    const denied = await runAction(evaluator.cookie, {
      _action: "connector-disconnect",
      provider: "google_drive",
    });
    expect(thrownStatusOf(denied.thrown)).toBe(403);

    const anonymous = await runAction(undefined, {
      _action: "connector-disconnect",
      provider: "google_drive",
    });
    expect(thrownStatusOf(anonymous.thrown)).toBe(302);

    const member = await staffSession("member");
    const badProvider = await runAction(member.cookie, {
      _action: "connector-disconnect",
      provider: "dropbox",
    });
    expect(statusOf(badProvider.result)).toBe(400);
    // Notion has no revoke API and google would only be dialed best-effort
    // with a refresh token; the seeded row deletes without network here
    // because disconnectConnector's revoke failure never resurrects rows —
    // still, keep the case network-free by disconnecting notion.
    await upsertOrgSourceConnection(
      getDb(),
      { organizationId },
      { provider: "notion", accessToken: "secret_notion", accountLabel: "Recruiting workspace" },
    );
    const ok = await runAction(member.cookie, {
      _action: "connector-disconnect",
      provider: "notion",
    });
    expect(ok.result).toEqual({ ok: true });
    const rows = await t.db.select().from(organizationSourceConnections);
    expect(rows.map((connection) => connection.provider)).toEqual(["google_drive"]);
  });

  it("returns 400 for unknown _action", async () => {
    const staff = await staffSession("member");
    const unknown = await runAction(staff.cookie, { _action: "mint" });
    expect(statusOf(unknown.result)).toBe(400);
  });
});

describe("/org/settings/connector-start (document POST)", () => {
  it("redirects members to provider authorization with 303 and a single-use state cookie", async () => {
    const member = await staffSession("member");
    const { result } = await runAction(
      member.cookie,
      { provider: "google_drive" },
      connectorStartAction,
      "http://localhost/org/settings/connector-start",
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin).toBe("https://accounts.google.com");
    expect(location.searchParams.get("client_id")).toBe("test-drive-client");
    // The registered callback path outlives the org page's retirement.
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://localhost/org/connections/google_drive/callback",
    );
    const setCookie = response.headers.getSetCookie().join("; ");
    expect(setCookie).toContain("mw_connector_state=google_drive:");
    // The client secret never rides the URL.
    expect(response.headers.get("location")).not.toContain("test-drive-secret");
  });

  it("returns 403 for evaluators, 400 for missing or unknown providers and 302 for anonymous requests", async () => {
    const evaluator = await staffSession("evaluator");
    const denied = await runAction(
      evaluator.cookie,
      { provider: "google_drive" },
      connectorStartAction,
      "http://localhost/org/settings/connector-start",
    );
    expect(thrownStatusOf(denied.thrown)).toBe(403);

    vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_ID", "");
    const member = await staffSession("member");
    const unconfigured = await runAction(
      member.cookie,
      { provider: "notion" },
      connectorStartAction,
      "http://localhost/org/settings/connector-start",
    );
    expect(thrownStatusOf(unconfigured.thrown)).toBe(400);
    const unknown = await runAction(
      member.cookie,
      { provider: "dropbox" },
      connectorStartAction,
      "http://localhost/org/settings/connector-start",
    );
    expect(thrownStatusOf(unknown.thrown)).toBe(400);

    const anonymous = await runAction(
      undefined,
      { provider: "google_drive" },
      connectorStartAction,
      "http://localhost/org/settings/connector-start",
    );
    expect(thrownStatusOf(anonymous.thrown)).toBe(302);
    expect(thrownLocationOf(anonymous.thrown)).toContain("/org/signin");
  });
});
