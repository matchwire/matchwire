import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  orgMemberships,
  persons,
  staffAuthOauthAccessTokens,
  staffAuthOauthClients,
  staffAuthUsers,
  hashOAuthToken,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-org-settings-ai";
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
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns cookie + person + auth-user ids. */
async function staffSession(): Promise<{ cookie: string; personId: string; authUserId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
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
  const authUser = first(
    await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, email)),
  );
  if (authUser.personId === null) throw new Error("auth user missing person binding");
  return {
    cookie: cookieOf(signedIn.headers),
    personId: authUser.personId,
    authUserId: authUser.id,
  };
}

/** One LIVE staff OAuth connection: DCR client + access token for the auth user. */
async function seedOAuthConnection(authUserId: string, clientName: string): Promise<string> {
  const client = first(
    await t.db
      .insert(staffAuthOauthClients)
      .values({
        name: clientName,
        clientId: `org-client-${randomUUID()}`,
        redirectUris: ["https://client.example/callback"],
      })
      .returning(),
  );
  await t.db.insert(staffAuthOauthAccessTokens).values({
    token: hashOAuthToken(`staff-at-${randomUUID()}`),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    clientId: client.clientId,
    userId: authUserId,
    scopes: ["posting:read", "evaluation:write", "offline_access"],
  });
  return client.clientId;
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(cookie?: string): Promise<{ result?: unknown; thrown?: unknown }> {
  const request = new Request("http://localhost/api/org-settings-ai", {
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
): Promise<{ result?: unknown; thrown?: unknown }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/org-settings-ai", {
    method: "POST",
    body: form,
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: unknown } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await action({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      out.thrown = error;
    }
    return new Response(null);
  });
  return out;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const thrownStatusOf = (thrown: unknown): number | undefined =>
  thrown instanceof Response
    ? thrown.status
    : (thrown as { init?: { status?: number } } | undefined)?.init?.status;

interface LoaderShape {
  mcpUrl: string | null;
  docsUrls: Record<string, string | null>;
  oauthConnections: Array<{ clientId: string; clientName: string | null; connectedAt: string }>;
}

describe("/api/org-settings-ai loader", () => {
  it("redirects anonymous and candidate sessions to /org/signin", async () => {
    const anonymous = await runLoader();
    expect(thrownStatusOf(anonymous.thrown)).toBe(302);
    const candidate = await candidateSession();
    const crossRealm = await runLoader(candidate.cookie);
    expect(thrownStatusOf(crossRealm.thrown)).toBe(302);
  });

  it("returns only the current member's connections (AC6)", async () => {
    const me = await staffSession();
    const teammate = await staffSession();
    const mine = await seedOAuthConnection(me.authUserId, "My Claude");
    await seedOAuthConnection(teammate.authUserId, "Teammate Claude");
    const { result } = await runLoader(me.cookie);
    const shape = result as LoaderShape;
    // The dark-env URL posture: honest nulls, never synthesized.
    expect(shape.mcpUrl).toBeNull();
    expect(shape.docsUrls).toEqual({ claude: null, codex: null });
    const row = {
      clientId: mine,
      clientName: "My Claude",
      connectedAt: expect.any(String),
      permissions: [
        "View job postings",
        "Save or request evaluations. Only requesters or admins can cancel an open request.",
        "Renew access without asking again",
      ],
      usable: null,
    };
    expect(shape.oauthConnections).toEqual([row]);
    const reread = async () =>
      ((await runLoader(me.cookie)).result as LoaderShape).oauthConnections;
    await t.db
      .update(orgMemberships)
      .set({ role: "evaluator" })
      .where(eq(orgMemberships.personId, me.personId));
    expect(await reread()).toEqual([
      {
        ...row,
        usable: [
          "Save your evaluations and comments for assigned candidates, and cancel an open evaluation request that you made yourself",
          "Renew access without asking again",
        ],
      },
    ]);
    await t.db
      .update(staffAuthOauthClients)
      .set({ disabled: true })
      .where(eq(staffAuthOauthClients.clientId, mine));
    expect(await reread()).toEqual([{ ...row, usable: [] }]);
    await t.db
      .update(staffAuthOauthClients)
      .set({ disabled: false })
      .where(eq(staffAuthOauthClients.clientId, mine));
    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, me.personId));
    expect(await reread()).toEqual([{ ...row, usable: [] }]);
  });
});

describe("/api/org-settings-ai action", () => {
  it("revokes only the caller's OAuth connection even for a shared client (AC6)", async () => {
    const me = await staffSession();
    const teammate = await staffSession();
    const clientId = await seedOAuthConnection(me.authUserId, "Shared Claude");
    // The teammate authorizes the SAME client — the closest forgery shape.
    await t.db.insert(staffAuthOauthAccessTokens).values({
      token: hashOAuthToken(`staff-at-${randomUUID()}`),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      clientId,
      userId: teammate.authUserId,
      scopes: ["posting:read", "search:read", "offline_access"],
    });
    // A forged personId field is simply never read — the session decides.
    const revoked = await runAction(me.cookie, {
      _action: "revoke-oauth",
      clientId,
      personId: teammate.personId,
    });
    expect(revoked.result).toEqual({ ok: true });
    const mineAfter = (await runLoader(me.cookie)).result as LoaderShape;
    expect(mineAfter.oauthConnections).toEqual([]);
    const theirsAfter = (await runLoader(teammate.cookie)).result as LoaderShape;
    expect(theirsAfter.oauthConnections.map((row) => row.clientId)).toEqual([clientId]);
  });

  it("rejects malformed clientId and unknown actions with 400, ignores unknown clients and redirects anonymous users", async () => {
    const me = await staffSession();
    const malformed = await runAction(me.cookie, { _action: "revoke-oauth", clientId: "" });
    expect(statusOf(malformed.result)).toBe(400);
    const noop = await runAction(me.cookie, { _action: "revoke-oauth", clientId: "ghost-client" });
    expect(noop.result).toEqual({ ok: true });
    const anonymous = await runAction(undefined, {
      _action: "revoke-oauth",
      clientId: "ghost-client",
    });
    expect(thrownStatusOf(anonymous.thrown)).toBe(302);
    const unknown = await runAction(me.cookie, { _action: "mint" });
    expect(statusOf(unknown.result)).toBe(400);
  });
});

async function candidateSession(): Promise<{ cookie: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return { cookie: cookieOf(result.headers) };
}
