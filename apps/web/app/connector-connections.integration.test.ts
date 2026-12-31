import { randomUUID } from "node:crypto";
import type { ConnectorFetchFn } from "@matchwire/connectors";
import {
  closeDb,
  createStaffInvitation,
  erasePerson,
  getDb,
  getOrgSourceConnection,
  organizations,
  organizationSourceConnections,
  persons,
  upsertOrgSourceConnection,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "./auth/staff-actions.server";
import {
  completeConnectorCallback,
  CONNECTOR_STATE_COOKIE,
  connectorStateCookieHeader,
  disconnectConnector,
} from "./connector-connections.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { loader as callbackLoader } from "./routes/org-connections-callback";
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
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID", "test-drive-client");
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET", "test-drive-secret");
  vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_ID", "test-notion-client");
  vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_SECRET", "test-notion-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Invite + accept + sign in one staff member; returns their cookie. */
async function staffSession(role: OrgMemberRole = "member"): Promise<{ cookie: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const cookie = signedIn.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { cookie };
}

async function runCallbackLoader(url: string, headers: Record<string, string>) {
  const request = new Request(url, { headers });
  const provider = new URL(url).pathname.split("/")[3];
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: { provider } } as never, async () => {
    result = await callbackLoader({
      request,
      context,
      params: { provider },
    } as unknown as Parameters<typeof callbackLoader>[0]);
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

const connectionCount = async () =>
  (await t.db.select().from(organizationSourceConnections)).length;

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

describe("connector callback", () => {
  it("requires a full-staff session on top of the state cookie (evaluators are refused)", async () => {
    const evaluator = await staffSession("evaluator");
    const thrown = await thrownBy(() =>
      runCallbackLoader("http://localhost/org/connections/google_drive/callback?state=x&code=c", {
        cookie: `${evaluator.cookie}; ${CONNECTOR_STATE_COOKIE}=google_drive:x`,
      }),
    );
    expect(statusOf(thrown)).toBe(403);
    expect(await connectionCount()).toBe(0);
  });

  it("refuses a missing or mismatched state with 400 and zero writes", async () => {
    const admin = await staffSession("admin");
    for (const cookie of [
      admin.cookie, // no state cookie at all
      `${admin.cookie}; ${CONNECTOR_STATE_COOKIE}=google_drive:other-nonce`, // nonce mismatch
      `${admin.cookie}; ${CONNECTOR_STATE_COOKIE}=notion:nonce-1`, // provider mismatch
    ]) {
      const thrown = await thrownBy(() =>
        runCallbackLoader(
          "http://localhost/org/connections/google_drive/callback?state=nonce-1&code=c",
          { cookie },
        ),
      );
      expect(statusOf(thrown)).toBe(400);
    }
    expect(await connectionCount()).toBe(0);
  });

  it("lands the provider's error back on the page without exchanging", async () => {
    const admin = await staffSession("admin");
    const result = await runCallbackLoader(
      "http://localhost/org/connections/google_drive/callback?state=nonce-1&error=access_denied",
      { cookie: `${admin.cookie}; ${CONNECTOR_STATE_COOKIE}=google_drive:nonce-1` },
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.headers.get("location")).toBe(
      "/org?settings=connections&connector_error=denied",
    );
    // The one-shot cookie clears on every terminal.
    expect(response.headers.getSetCookie().join(";")).toContain(`${CONNECTOR_STATE_COOKIE}=;`);
    expect(await connectionCount()).toBe(0);
  });

  it("completes the exchange, upserts the org's one connection, and never leaks tokens", async () => {
    const { impl } = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: {
          access_token: "ya29.secret-access",
          refresh_token: "1//secret-refresh",
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/drive.readonly",
        },
      },
      "https://www.googleapis.com/drive/v3/about?*": {
        status: 200,
        body: { user: { emailAddress: "recruiting@example.com" } },
      },
    });
    const request = new Request(
      "http://localhost/org/connections/google_drive/callback?state=nonce-1&code=code-1",
      {
        headers: {
          cookie: connectorStateCookieHeader("google_drive", "nonce-1").split(";")[0] ?? "",
        },
      },
    );
    const response = await completeConnectorCallback(
      { context: { organizationId }, personId: inviterId },
      request,
      "google_drive",
      { fetchImpl: impl },
    );
    expect(response.headers.get("location")).toBe(
      "/org?settings=connections&connected=google_drive",
    );
    const row = await getOrgSourceConnection(getDb(), { organizationId }, "google_drive");
    expect(row?.accessToken).toBe("ya29.secret-access");
    expect(row?.refreshToken).toBe("1//secret-refresh");
    expect(row?.accountLabel).toBe("recruiting@example.com");

    // Token material never leaves the choke's view projection — the wire
    // read is pinned by api-org-settings-connections.integration.test.ts.
  });

  it("stores nothing for a person who was erased while they were at the provider", async () => {
    const { impl } = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: {
          access_token: "ya29.late",
          refresh_token: "1//late",
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/drive.readonly",
        },
      },
      "https://www.googleapis.com/drive/v3/about?*": {
        status: 200,
        body: { user: { emailAddress: "erased@example.com" } },
      },
    });
    await erasePerson(getDb(), inviterId, { deleteStoredObjects: async () => {} });
    const response = await completeConnectorCallback(
      { context: { organizationId }, personId: inviterId },
      new Request(
        "http://localhost/org/connections/google_drive/callback?state=nonce-1&code=code-1",
        {
          headers: {
            cookie: connectorStateCookieHeader("google_drive", "nonce-1").split(";")[0] ?? "",
          },
        },
      ),
      "google_drive",
      { fetchImpl: impl },
    );
    expect(response.headers.get("location")).toBe(
      "/org?settings=connections&connector_error=exchange",
    );
    expect(await connectionCount()).toBe(0);
  });

  it("refuses a grant that lacks drive.readonly with the denied banner, zero writes, no label fetch", async () => {
    const { impl, calls } = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: {
          access_token: "ya29.narrow",
          refresh_token: "1//narrow",
          expires_in: 3600,
          scope: "openid email",
        },
      },
      "https://www.googleapis.com/drive/v3/about?*": {
        status: 200,
        body: { user: { emailAddress: "never@example.com" } },
      },
    });
    const request = new Request(
      "http://localhost/org/connections/google_drive/callback?state=nonce-1&code=code-1",
      {
        headers: {
          cookie: connectorStateCookieHeader("google_drive", "nonce-1").split(";")[0] ?? "",
        },
      },
    );
    const response = await completeConnectorCallback(
      { context: { organizationId }, personId: inviterId },
      request,
      "google_drive",
      { fetchImpl: impl },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/org?settings=connections&connector_error=denied",
    );
    expect(response.headers.getSetCookie().join(";")).toContain(`${CONNECTOR_STATE_COOKIE}=;`);
    expect(await connectionCount()).toBe(0);
    expect(calls.filter((call) => call.includes("/drive/v3/about"))).toHaveLength(0);
  });

  it("leaves an existing connection untouched when a narrowed re-grant is refused", async () => {
    await upsertOrgSourceConnection(
      getDb(),
      { organizationId },
      {
        provider: "google_drive",
        accessToken: "stored-before-regrant",
        refreshToken: "refresh-before-regrant",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
        scope: "https://www.googleapis.com/auth/drive.readonly",
        accountLabel: "existing@example.com",
      },
    );
    const { impl } = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: { access_token: "ya29.narrow", expires_in: 3600, scope: "openid email" },
      },
    });
    const request = new Request(
      "http://localhost/org/connections/google_drive/callback?state=nonce-1&code=code-1",
      {
        headers: {
          cookie: connectorStateCookieHeader("google_drive", "nonce-1").split(";")[0] ?? "",
        },
      },
    );
    const response = await completeConnectorCallback(
      { context: { organizationId }, personId: inviterId },
      request,
      "google_drive",
      { fetchImpl: impl },
    );
    expect(response.headers.get("location")).toBe(
      "/org?settings=connections&connector_error=denied",
    );
    const row = await getOrgSourceConnection(getDb(), { organizationId }, "google_drive");
    expect(row?.accessToken).toBe("stored-before-regrant");
    expect(row?.accountLabel).toBe("existing@example.com");
    expect(row?.invalidAt).toBeNull();
    expect(await connectionCount()).toBe(1);
  });

  it("maps an exchange failure to the honest banner redirect with zero writes", async () => {
    const { impl } = fakeFetch({
      "https://oauth2.googleapis.com/token": { status: 500, body: { error: "backend" } },
    });
    const request = new Request(
      "http://localhost/org/connections/notion/callback?state=nonce-2&code=code-2",
      { headers: { cookie: connectorStateCookieHeader("notion", "nonce-2").split(";")[0] ?? "" } },
    );
    const response = await completeConnectorCallback(
      { context: { organizationId }, personId: inviterId },
      request,
      "notion",
      { fetchImpl: impl },
    );
    expect(response.headers.get("location")).toBe(
      "/org?settings=connections&connector_error=exchange",
    );
    expect(await connectionCount()).toBe(0);
  });
});

describe("connector-disconnect", () => {
  it("best-effort revokes Google with the refresh token; revoke failure still deletes", async () => {
    const seed = () =>
      upsertOrgSourceConnection(
        getDb(),
        { organizationId },
        {
          provider: "google_drive",
          accessToken: "ya29.a",
          refreshToken: "1//r",
          accountLabel: "recruiting@example.com",
        },
      );
    await seed();
    const revoked = fakeFetch({
      "https://oauth2.googleapis.com/revoke": { status: 200, body: "" },
    });
    expect(
      await disconnectConnector({ organizationId }, "google_drive", { fetchImpl: revoked.impl }),
    ).toBe(true);
    expect(revoked.calls).toEqual(["https://oauth2.googleapis.com/revoke"]);
    expect(await connectionCount()).toBe(0);

    await seed();
    const failing = fakeFetch({
      "https://oauth2.googleapis.com/revoke": new Error("ECONNRESET"),
    });
    expect(
      await disconnectConnector({ organizationId }, "google_drive", { fetchImpl: failing.impl }),
    ).toBe(true);
    expect(await connectionCount()).toBe(0);

    // Nothing connected → false, no network.
    const idle = fakeFetch({});
    expect(
      await disconnectConnector({ organizationId }, "google_drive", { fetchImpl: idle.impl }),
    ).toBe(false);
    expect(idle.calls).toEqual([]);
  });
});
