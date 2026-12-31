import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  markStaffOnboarded,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader as staffShellLoader } from "../layouts/staff-shell";
import { loader } from "./org-home";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;
let previousBackendUrl: string | undefined;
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
  previousBackendUrl = process.env.MW_PUBLIC_BACKEND_URL;
  delete process.env.MW_PUBLIC_BACKEND_URL;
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
afterEach(() => {
  if (previousBackendUrl === undefined) delete process.env.MW_PUBLIC_BACKEND_URL;
  else process.env.MW_PUBLIC_BACKEND_URL = previousBackendUrl;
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

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string): Promise<LoaderData> {
  const request = new Request("http://localhost/org", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

async function onboardedStaffSession(role: OrgMemberRole): Promise<{ cookie: string }> {
  const session = await staffSession(role);
  await markStaffOnboarded(getDb(), { organizationId }, { personId: session.personId });
  return session;
}

describe("staff home loader on /org", () => {
  it("returns staff board data without the candidate home branch", async () => {
    const { cookie } = await onboardedStaffSession("member");
    const data = await runLoader(cookie);
    expect(data.shell.isAdmin).toBe(false);
    expect(data.shell.isEvaluator).toBe(false);
    expect(data.board).toEqual([]);
    expect(data.weekConsidered).toBeNull();
    expect(Object.keys(data).sort()).toEqual(
      [
        "advanceVerdicts",
        "board",
        "dayOneHref",
        "metaTitle",
        "shell",
        "top",
        "weekConsidered",
      ].sort(),
    );
    expect(data.metaTitle).toMatch(/ — matchwire$/);
  });

  it("omits board and dayOneHref for evaluators", async () => {
    const { cookie } = await onboardedStaffSession("evaluator");
    const data = await runLoader(cookie);
    expect(data.shell.isEvaluator).toBe(true);
    expect(data.board).toBeNull();
    expect(data.dayOneHref).toBeNull();
  });

  it("redirects anonymous visitors to /org/signin?returnTo=/org", async () => {
    const thrown = await thrownBy(() => runLoader());
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/org/signin?returnTo=%2Forg");
  });

  it("sends new members to /org/ready and admins to /company", async () => {
    const member = await staffSession("member");
    const memberThrown = await thrownBy(() => runLoader(member.cookie));
    expect((memberThrown as Response).headers.get("location")).toBe("/org/ready");
    const admin = await staffSession("admin");
    const adminThrown = await thrownBy(() => runLoader(admin.cookie));
    expect((adminThrown as Response).headers.get("location")).toBe("/company");
  });

  it("redirects mandatory two-factor setup to /org/onboarding without TOTP", async () => {
    const { cookie } = await onboardedStaffSession("member");
    await t.db
      .update(organizations)
      .set({ requireStaffTwoFactor: true })
      .where(eq(organizations.id, organizationId));
    const thrown = await thrownBy(() => runLoader(cookie));
    expect(thrown).toBeInstanceOf(Response);
    // `/org` is a restorable staff destination, so the gate carries it back —
    // for an ONBOARDED member. An un-onboarded one never gets this far: see
    // the layout's first-run gate below.
    expect((thrown as Response).headers.get("location")).toBe("/org/onboarding?returnTo=%2Forg");
  });

  it("redirects new admins from /org to /company through the parent staff shell", async () => {
    const admin = await staffSession("admin");
    const request = new Request("http://localhost/org", { headers: { cookie: admin.cookie } });
    const thrown = await thrownBy(() =>
      staffShellLoader({ request, params: {} } as unknown as Parameters<
        typeof staffShellLoader
      >[0]),
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("location")).toBe("/company");
  });
});
