import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  legalAcceptances,
  organizations,
  orgMemberships,
  orgStaffInvitations,
  persons,
  removeOrgMember,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { resetEditionState } from "@matchwire/edition/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/staff-actions.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/staff-actions.server")>();
  return {
    ...actual,
    signInStaffWithPasswordJustSet: vi.fn(actual.signInStaffWithPasswordJustSet),
  };
});

import { signInStaffWithPasswordJustSet } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { getStaffSession } from "../staff-session.server";
import { restoreCommunityEdition } from "../testing/paused-organizations";
import { action, loader } from "./org-invite";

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
  resetEditionState();
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(signInStaffWithPasswordJustSet).mockReset();
  await restoreCommunityEdition();
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Invitation Test Ltd.", requireStaffTwoFactor: false })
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

interface DataResult {
  data?: Record<string, unknown>;
  init?: { status?: number } | null;
}

const statusOf = (r: unknown) => (r as DataResult).init?.status;
const payloadOf = (r: unknown) => (r as DataResult).data ?? (r as Record<string, unknown>);

async function seedInvitation(
  email = "invitee@example.com",
  role: "admin" | "member" | "evaluator" = "member",
): Promise<string> {
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  return created.token;
}

/**
 * The URL the mail and the row's copy build (D-232): the token rides the
 * query. `params` is what the router hands the route — nothing, since the
 * route's path takes no value; a test may hand it more to show it is unread.
 */
function invitationRequest(
  token: string,
  init: RequestInit = {},
  params: Record<string, string> = {},
): { request: Request; params: Record<string, string> } {
  const url = `http://localhost/org/invite?token=${encodeURIComponent(token)}`;
  return { request: new Request(url, init), params };
}

async function runLoader(token: string, params: Record<string, string> = {}): Promise<unknown> {
  const { request } = invitationRequest(token, { headers: { "accept-language": "en" } }, params);
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, context, params } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return result;
}

async function runAction(token: string, fields: Record<string, string>): Promise<unknown> {
  const { request, params } = invitationRequest(token, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "accept-language": "en",
    },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, context, params } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

const PASSWORD = "staff password 123";
const acceptFields = (password = PASSWORD) => ({ name: "Invited Staff", password });

const INVALID_MESSAGE =
  "This invitation link is not valid. It may have expired or already been used. Ask the administrator who invited you to send a new one.";

const cookieOf = (headers: Headers) =>
  headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");

describe("GET peeks (AC-1/AC-2/AC-3/AC-7)", () => {
  it("a live token resolves the organization, role and address and consumes nothing — repeated GETs alike", async () => {
    const token = await seedInvitation("Peek@Example.com", "evaluator");
    for (let i = 0; i < 2; i += 1) {
      expect(payloadOf(await runLoader(token))).toEqual({
        invitation: {
          organizationName: "Invitation Test Ltd.",
          email: "peek@example.com",
          role: "evaluator",
        },
        metaTitle: "Create a staff account — matchwire",
      });
    }
    expect(first(await t.db.select().from(orgStaffInvitations)).acceptedAt).toBeNull();
    expect(await t.db.select().from(orgMemberships)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
  });

  it("an unknown token peeks null with the invalid title", async () => {
    expect(payloadOf(await runLoader("no-such-token"))).toEqual({
      invitation: null,
      metaTitle: "This invitation link is not valid — matchwire",
    });
  });

  it("a request carrying no token peeks nothing and draws the invalid face", async () => {
    const seeded = await seedInvitation("untouched@example.com");
    expect(payloadOf(await runLoader(""))).toEqual({
      invitation: null,
      metaTitle: "This invitation link is not valid — matchwire",
    });
    // A token handed in the route's params is not read: the query is the one source.
    expect(payloadOf(await runLoader("", { token: seeded }))).toMatchObject({ invitation: null });
    // Nothing was consumed by the empty requests; the seeded row still peeks.
    expect(payloadOf(await runLoader(seeded))).toMatchObject({
      invitation: { email: "untouched@example.com" },
    });
  });

  it("the link a removed member already used draws the invalid face, and its POST is the one refusal with nothing restored", async () => {
    const token = await seedInvitation("removed@example.com");
    expect(((await runAction(token, acceptFields())) as Response).headers.get("location")).toBe(
      "/org",
    );
    const login = first(await t.db.select().from(staffAuthUsers));
    await removeOrgMember(getDb(), { organizationId }, { personId: login.personId });

    expect(payloadOf(await runLoader(token))).toMatchObject({ invitation: null });
    const replay = await runAction(token, acceptFields("another password 456"));
    expect(statusOf(replay)).toBe(400);
    expect((payloadOf(replay) as { error?: string }).error).toBe(INVALID_MESSAGE);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
    expect(await t.db.select().from(orgMemberships)).toHaveLength(0);
  });
});

describe("POST creates and signs in (AC-8/AC-10)", () => {
  it("issues the account, signs in via REAL better-auth and redirects to /org with the session cookie; the ledger stays empty", async () => {
    const { calls, starts } = await observeAuth();
    const token = await seedInvitation();
    const result = await runAction(token, acceptFields());
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/org");
    const cookie = cookieOf(response.headers);
    expect(cookie).not.toBe("");

    const session = await getStaffSession(
      new Request("http://localhost/org/ready", { headers: { cookie } }),
    );
    expect(session?.email).toBe("invitee@example.com");
    expect(session?.organizationId).toBe(organizationId);
    expect(first(await t.db.select().from(orgMemberships)).role).toBe("member");
    expect(first(await t.db.select().from(staffAuthUsers)).emailVerified).toBe(true);
    expect(first(await t.db.select().from(orgStaffInvitations)).acceptedAt).not.toBeNull();
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
    expect(signInStaffWithPasswordJustSet).toHaveBeenCalledTimes(1);
    expect(starts).toEqual([
      {
        operation: expect.any(Object),
        entry: "invitation",
        realm: "staff",
        startedAt: expect.any(String),
      },
    ]);
    expect(calls.map((c) => c.event)).toEqual(["staff_invited"]);
    expect(calls[0]?.operation).toBe(starts[0]?.operation);
  });

  it("a sign-in that does not resolve (or asks for a TOTP step) sends the ISSUED account to /org/signin?accepted=1", async () => {
    const { calls } = await observeAuth();
    vi.mocked(signInStaffWithPasswordJustSet).mockResolvedValueOnce({
      ok: false,
      status: 400,
      error: "sign-in failed",
    });
    const failed = (await runAction(
      await seedInvitation("failed@example.com"),
      acceptFields(),
    )) as Response;
    expect(failed.status).toBe(302);
    expect(failed.headers.get("location")).toBe("/org/signin?accepted=1");
    expect(failed.headers.getSetCookie()).toHaveLength(0);

    vi.mocked(signInStaffWithPasswordJustSet).mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ "set-cookie": "two_factor=pending; Path=/" }),
      twoFactorPending: true,
    });
    const pending = (await runAction(
      await seedInvitation("pending@example.com"),
      acceptFields(),
    )) as Response;
    expect(pending.headers.get("location")).toBe("/org/signin?accepted=1");
    expect(calls.map((c) => c.event)).toEqual(["staff_invited", "staff_invited"]);
    // Both accounts ARE issued — the person signs in normally.
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(2);
  });

  it("refuses an empty name, an empty password and a short password before any issuance — each bound to its field", async () => {
    const token = await seedInvitation();
    const emptyName = await runAction(token, { name: "", password: PASSWORD });
    expect(statusOf(emptyName)).toBe(400);
    expect(payloadOf(emptyName)).toEqual({ error: "Enter a display name.", field: "name" });
    const emptyPassword = await runAction(token, { name: "x", password: "" });
    expect(statusOf(emptyPassword)).toBe(400);
    expect(payloadOf(emptyPassword)).toEqual({
      error: "Enter your password.",
      field: "password",
    });
    const short = await runAction(token, acceptFields("short"));
    expect(statusOf(short)).toBe(400);
    expect(payloadOf(short)).toEqual({
      error: "Password must be at least 8 characters.",
      field: "password",
    });
    expect(first(await t.db.select().from(orgStaffInvitations)).acceptedAt).toBeNull();
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
    expect(signInStaffWithPasswordJustSet).not.toHaveBeenCalled();
  });

  it("a token consumed between the GET and the POST meets the one stable refusal — the double guard", async () => {
    const token = await seedInvitation();
    expect(payloadOf(await runLoader(token))).toMatchObject({
      invitation: { email: "invitee@example.com" },
    });
    expect(((await runAction(token, acceptFields())) as Response).headers.get("location")).toBe(
      "/org",
    );
    const replay = await runAction(token, acceptFields());
    expect(statusOf(replay)).toBe(400);
    expect((payloadOf(replay) as { error?: string }).error).toBe(INVALID_MESSAGE);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);
    // And the revalidated GET now draws the invalid face.
    expect(payloadOf(await runLoader(token))).toMatchObject({ invitation: null });
  });
});
