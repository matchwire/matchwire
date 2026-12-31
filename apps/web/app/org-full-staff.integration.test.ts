import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  orgMemberships,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "./auth/staff-actions.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { requireFullStaff } from "./org.server";
import { loader as messageThreadLoader } from "./routes/message-thread";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Behavioral backstop for `requireFullStaff`, the ONE full-staff gate: with a
 * real database, admin and member pass, and both a session without an
 * `org_memberships` row and an evaluator get a typed 403 the shared shell
 * ErrorBoundary renders. The membership refusal matches the roster-consulting
 * write seams (ADR-0185) — a state `saveThreadWorkstate` refuses never reaches
 * a staff screen. The structural counterpart is `org-gate-coverage.test.ts`
 * (every surface pinned to this gate or `requireOrgAdmin`).
 */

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
});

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
  const cookie = signedIn.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { cookie, personId: person.id };
}

async function runGate(cookie: string | undefined): Promise<unknown> {
  const request = new Request("http://localhost/jobs", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await requireFullStaff(request, context);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const sessionOf = (result: unknown): { personId?: string } => result as { personId?: string };

describe("requireFullStaff — the full-staff gate", () => {
  it("member and admin pass", async () => {
    const member = await staffSession("member");
    expect(sessionOf(await runGate(member.cookie)).personId).toBe(member.personId);
    const admin = await staffSession("admin");
    expect(sessionOf(await runGate(admin.cookie)).personId).toBe(admin.personId);
  });

  it("a session whose membership row is gone gets the typed notOrgMember 403", async () => {
    const session = await staffSession("member");
    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, session.personId));
    const thrown = await thrownBy(() => runGate(session.cookie));
    expect(statusOf(thrown)).toBe(403);
    expect(dataOf(thrown)).toBe("You are not a member of this organization.");
  });

  it("evaluator gets the typed evaluatorRestricted 403", async () => {
    const { cookie } = await staffSession("evaluator");
    const thrown = await thrownBy(() => runGate(cookie));
    expect(statusOf(thrown)).toBe(403);
    expect(dataOf(thrown)).toBe(
      "This page is for the hiring team's members. An evaluator's access cannot open it.",
    );
  });

  it("the thread screen never renders for a membership-less session — its loader 403s at the gate", async () => {
    const session = await staffSession("member");
    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, session.personId));
    const request = new Request(`http://localhost/messages/${randomUUID()}`, {
      headers: { cookie: session.cookie },
    });
    const context = new RouterContextProvider();
    const thrown = await thrownBy(async () =>
      i18nextMiddleware({ request, context, params: {} } as never, async () => {
        await messageThreadLoader({
          request,
          params: { threadId: randomUUID() },
          context,
        } as never);
        return new Response(null);
      }),
    );
    expect(statusOf(thrown)).toBe(403);
    expect(dataOf(thrown)).toBe("You are not a member of this organization.");
  });
});
