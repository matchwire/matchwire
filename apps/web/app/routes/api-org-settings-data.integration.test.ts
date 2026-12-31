import { randomUUID } from "node:crypto";
import {
  candidateAuthUsers,
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  orgMemberships,
  persons,
  staffAuthSessions,
  staffAuthUsers,
  upsertOrgSourceConnection,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import type { StaffDataSettingsData } from "../components/settings/staff-data-settings";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-org-settings-data";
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

/** Invite + accept + sign in one staff member; returns their cookie + identity. */
async function staffSession(
  role: OrgMemberRole = "member",
): Promise<{ cookie: string; personId: string; email: string }> {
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
  return { cookie: cookieOf(signedIn.headers), personId: person.id, email };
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

async function runLoader(cookie?: string): Promise<{ result?: unknown; thrown?: Response }> {
  const request = new Request("http://localhost/api/org-settings-data", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await loader({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      if (error instanceof Response) out.thrown = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

async function runAction(
  cookie: string | undefined,
  fields: Record<string, string>,
): Promise<{ result?: unknown; thrown?: Response }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/org-settings-data", {
    method: "POST",
    body: form,
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await action({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      if (error instanceof Response) out.thrown = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data ?? result;

/** The loader's whole key set, sorted — no last-admin judgement rides the read. */
const LOADER_KEYS = ["connections", "name", "orgOnly"];
const NO_CONNECTIONS = { ending: [], staying: [] };

describe("/api/org-settings-data loader", () => {
  it("redirects anonymous and candidate sessions to /org/signin", async () => {
    const anonymous = await runLoader();
    expect(anonymous.thrown).toBeInstanceOf(Response);
    expect(anonymous.thrown?.status).toBe(302);
    expect(anonymous.thrown?.headers.get("location")).toContain("/org/signin");
    const candidate = await candidateSession();
    const crossRealm = await runLoader(candidate.cookie);
    expect(crossRealm.thrown?.status).toBe(302);
    expect(crossRealm.thrown?.headers.get("location")).toContain("/org/signin");
  });

  it("returns only name, orgOnly and connections for members, sole admins and multiple admins", async () => {
    const member = await staffSession();
    const memberRead = (await runLoader(member.cookie)).result;
    expect(memberRead).toEqual({
      name: "Staff Member",
      orgOnly: true,
      connections: NO_CONNECTIONS,
    });
    expect(Object.keys(memberRead as object).sort()).toEqual(LOADER_KEYS);

    const soleAdmin = await staffSession("admin");
    const soleAdminRead = (await runLoader(soleAdmin.cookie)).result;
    expect(soleAdminRead).toEqual({
      name: "Staff Member",
      orgOnly: true,
      connections: NO_CONNECTIONS,
    });
    expect(Object.keys(soleAdminRead as object).sort()).toEqual(LOADER_KEYS);

    await staffSession("admin");
    const pairedAdminRead = (await runLoader(soleAdmin.cookie)).result;
    expect(pairedAdminRead).toEqual({
      name: "Staff Member",
      orgOnly: true,
      connections: NO_CONNECTIONS,
    });
    expect(Object.keys(pairedAdminRead as object).sort()).toEqual(LOADER_KEYS);
  });

  it("derives orgOnly from missing candidate_auth_users and keeps the same keys even for sole admins elsewhere", async () => {
    const staff = await staffSession();
    // The person also holds a candidate account → NOT org-only.
    await t.db
      .insert(candidateAuthUsers)
      .values({ name: "Staff Member", email: staff.email, personId: staff.personId });
    // Sole admin of ANOTHER organization: the read says nothing about it.
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Another organization" }).returning(),
    ).id;
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrg, personId: staff.personId, role: "admin" });

    const read = (await runLoader(staff.cookie)).result;
    expect(read).toEqual({
      name: "Staff Member",
      orgOnly: false,
      connections: NO_CONNECTIONS,
    });
    expect(Object.keys(read as object).sort()).toEqual(LOADER_KEYS);
  });
});

describe("/api/org-settings-data loader: the connections an erasure touches", () => {
  beforeEach(() => {
    vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID", "test-drive-client");
    vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET", "test-drive-secret");
    vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_ID", "test-notion-client");
    vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_SECRET", "test-notion-secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** The person's own Drive account and a Notion workspace on the session's organization. */
  async function connectBoth(email: string) {
    for (const [provider, accountLabel] of [
      ["google_drive", email.toUpperCase()],
      ["notion", "Recruiting workspace"],
    ] as const) {
      await upsertOrgSourceConnection(
        getDb(),
        { organizationId },
        { provider, accountLabel, accessToken: "secret-access", refreshToken: "secret-refresh" },
      );
    }
  }
  const connectionsOf = async (cookie: string) =>
    ((await runLoader(cookie)).result as StaffDataSettingsData).connections;

  it("returns both kinds without a token", async () => {
    const staff = await staffSession();
    await connectBoth(staff.email);
    const connections = await connectionsOf(staff.cookie);
    const named = { organizationId, organizationName: "Hiring Company" };
    expect(connections).toEqual({
      ending: [{ ...named, provider: "google_drive", accountLabel: staff.email.toUpperCase() }],
      staying: [{ ...named, provider: "notion", accountLabel: "Recruiting workspace" }],
    });
    expect(JSON.stringify(connections)).not.toContain("secret");
  });

  it("returns nothing for a candidate-account holder and no staying kind for an evaluator", async () => {
    const dual = await staffSession();
    await connectBoth(dual.email);
    await t.db
      .insert(candidateAuthUsers)
      .values({ name: "Staff Member", email: dual.email, personId: dual.personId });
    expect(await connectionsOf(dual.cookie)).toEqual(NO_CONNECTIONS);

    const evaluator = await staffSession("evaluator");
    await connectBoth(evaluator.email);
    const connections = await connectionsOf(evaluator.cookie);
    expect(connections.ending).toHaveLength(1);
    expect(connections.staying).toEqual([]);
  });

  it("leaves out a staying connection whose provider the connections tab does not draw", async () => {
    const staff = await staffSession();
    await connectBoth(staff.email);
    vi.unstubAllEnvs();
    const connections = await connectionsOf(staff.cookie);
    expect(connections.ending).toHaveLength(1);
    expect(connections.staying).toEqual([]);
  });
});

describe("/api/org-settings-data action (_action=erase)", () => {
  it("removes membership and signs out to /org/signin", async () => {
    const staff = await staffSession();
    const { thrown } = await runAction(staff.cookie, { _action: "erase" });
    expect(thrown).toBeInstanceOf(Response);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toBe("/org/signin");
    expect(thrown?.headers.getSetCookie().length).toBeGreaterThan(0);

    expect(
      await t.db.select().from(orgMemberships).where(eq(orgMemberships.personId, staff.personId)),
    ).toHaveLength(0);
    // The staff session is dead: the old cookie no longer authenticates.
    const stale = await runLoader(staff.cookie);
    expect(stale.thrown?.status).toBe(302);
    expect(stale.thrown?.headers.get("location")).toContain("/org/signin");
  });

  it("returns typed 400 last_admin without writes or session loss", async () => {
    const soleAdmin = await staffSession("admin");
    const { result } = await runAction(soleAdmin.cookie, { _action: "erase" });
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({ refused: "last_admin" });
    // Zero writes: the seat is intact and the session still authenticates.
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);
    expect((await runLoader(soleAdmin.cookie)).result).toEqual({
      name: "Staff Member",
      orgOnly: true,
      connections: NO_CONNECTIONS,
    });
  });

  it("signs out to /org/signin when membership is already gone", async () => {
    const staff = await staffSession();
    // The seat was removed elsewhere while the modal stayed open.
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, staff.personId),
        ),
      );
    const { thrown } = await runAction(staff.cookie, { _action: "erase" });
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toBe("/org/signin");
  });

  it("rejects unknown self-deletion actions with 400 and sends anonymous requests to /org/signin", async () => {
    const staff = await staffSession();
    const bad = await runAction(staff.cookie, { _action: "export" });
    expect(statusOf(bad.result)).toBe(400);
    const anonymous = await runAction(undefined, { _action: "erase" });
    expect(anonymous.thrown?.status).toBe(302);
    expect(anonymous.thrown?.headers.get("location")).toContain("/org/signin");
  });
});

describe("/api/org-settings-data action (_action=erase-person)", () => {
  it("deletes person, membership and staff account for eligible organization-only users and signs out to /org/signin", async () => {
    const staff = await staffSession();

    const { thrown } = await runAction(staff.cookie, { _action: "erase-person" });
    expect(thrown).toBeInstanceOf(Response);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toBe("/org/signin");
    expect(thrown?.headers.getSetCookie().length).toBeGreaterThan(0);

    // Erasure, not removal: seat AND person die together.
    expect(await t.db.select().from(persons).where(eq(persons.id, staff.personId))).toHaveLength(0);
    expect(
      await t.db.select().from(orgMemberships).where(eq(orgMemberships.personId, staff.personId)),
    ).toHaveLength(0);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthSessions)).toHaveLength(0);
    // The staff session is dead: the old cookie no longer authenticates.
    const stale = await runLoader(staff.cookie);
    expect(stale.thrown?.status).toBe(302);
    expect(stale.thrown?.headers.get("location")).toContain("/org/signin");
  });

  it("names the organization in a typed 400 for sole admins elsewhere without writing or ending the session", async () => {
    // Sole admin of ANOTHER organization — erasePerson guards every admin
    // membership, so the session org's admin count is irrelevant.
    const staff = await staffSession();
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Another organization" }).returning(),
    ).id;
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrg, personId: staff.personId, role: "admin" });

    const { result } = await runAction(staff.cookie, { _action: "erase-person" });
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({ refused: "last_admin", orgs: ["Another organization"] });
    // Zero writes: person and seat intact, the session still authenticates.
    expect(await t.db.select().from(persons).where(eq(persons.id, staff.personId))).toHaveLength(1);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);
    expect((await runLoader(staff.cookie)).thrown).toBeUndefined();
  });

  it("rejects direct candidate account deletion requests with 400 even when the UI hides deletion", async () => {
    const staff = await staffSession();
    await t.db
      .insert(candidateAuthUsers)
      .values({ name: "Staff Member", email: staff.email, personId: staff.personId });

    const { result } = await runAction(staff.cookie, { _action: "erase-person" });
    expect(statusOf(result)).toBe(400);
    // Zero writes: the person, the seat, and the candidate realm all survive.
    expect(await t.db.select().from(persons).where(eq(persons.id, staff.personId))).toHaveLength(1);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);
    expect(
      await t.db
        .select()
        .from(candidateAuthUsers)
        .where(eq(candidateAuthUsers.personId, staff.personId)),
    ).toHaveLength(1);
  });

  it("redirects anonymous posts to /org/signin", async () => {
    const anonymous = await runAction(undefined, { _action: "erase-person" });
    expect(anonymous.thrown?.status).toBe(302);
    expect(anonymous.thrown?.headers.get("location")).toContain("/org/signin");
  });
});
