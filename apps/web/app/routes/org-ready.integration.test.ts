import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  getOrgMembership,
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
import { action, loader } from "./org-ready";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), every staff role may load the ready page
 * and gets the same loader keys (D-157) — the loader reads no
 * membership, role or job — and only the explicit completion POST marks
 * onboarding: a page read writes nothing. The public MCP and docs URLs come
 * from configuration; component tests cover the rendering.
 */

let t: TestDb;
let previousUrl: string | undefined;
let previousBackendUrl: string | undefined;
let previousDocsUrl: string | undefined;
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
  previousDocsUrl = process.env.MW_PUBLIC_DOCS_URL;
  delete process.env.MW_PUBLIC_DOCS_URL;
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
  if (previousDocsUrl === undefined) delete process.env.MW_PUBLIC_DOCS_URL;
  else process.env.MW_PUBLIC_DOCS_URL = previousDocsUrl;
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

async function runLoader(cookie?: string, path = "/org/ready"): Promise<LoaderData> {
  // Pin English for the title and the unprefixed manual URL.
  const request = new Request(`http://localhost${path}`, {
    headers: cookie === undefined ? {} : { cookie: `${cookie}; mw_locale=en` },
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

async function onboardedAtOf(personId: string): Promise<Date | null> {
  const membership = await getOrgMembership(getDb(), { organizationId }, { personId });
  return membership?.onboardedAt ?? null;
}

async function runAction(cookie: string, path = "/org/ready"): Promise<Response> {
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let thrown: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      await action({ request, context, params: {} } as unknown as Parameters<typeof action>[0]);
    } catch (error) {
      thrown = error;
    }
    return new Response(null);
  });
  if (!(thrown instanceof Response)) throw new Error("action did not redirect");
  return thrown;
}

describe("/org/ready loader", () => {
  it("redirects an unauthenticated visitor to /org/signin", async () => {
    const thrown = await thrownBy(() => runLoader());
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe(
      "/org/signin?returnTo=%2Forg%2Fready",
    );
  });

  it("returns only metaTitle, mcpUrl, docsUrls and the primary action variant for every staff role (D-157, D-220)", async () => {
    for (const role of ["admin", "member", "evaluator"] as const) {
      const { cookie } = await staffSession(role);
      const data = await runLoader(cookie);
      // Key-set identity: no role, viewer fact, org name or face survives.
      expect(Object.keys(data).sort(), role).toEqual([
        "continuesElsewhere",
        "docsUrls",
        "mcpUrl",
        "metaTitle",
      ]);
      expect(data.continuesElsewhere, role).toBe(false);
      expect(data.metaTitle, role).toBe("You're ready — matchwire");
    }
  });

  it("leaves onboarded_at untouched on loader reads", async () => {
    const { cookie, personId } = await staffSession("member");
    expect(await onboardedAtOf(personId)).toBeNull();
    await runLoader(cookie);
    await runLoader(cookie);
    expect(await onboardedAtOf(personId)).toBeNull();
  });

  it("shares destination validation with the action and offers Continue only for valid destinations", async () => {
    const { cookie } = await staffSession("evaluator");
    const arm = async (path: string) => (await runLoader(cookie, path)).continuesElsewhere;
    expect(await arm("/org/ready?returnTo=%2Fevaluation-requests")).toBe(true);
    expect(await arm("/org/ready")).toBe(false);
    expect(await arm(`/org/ready?returnTo=${encodeURIComponent("//evil.example")}`)).toBe(false);
    expect(await arm(`/org/ready?returnTo=${encodeURIComponent("/org/ready")}`)).toBe(false);
    expect(await arm(`/org/ready?returnTo=${encodeURIComponent("/org")}`)).toBe(false);
  });

  it("uses the configured MW_PUBLIC_BACKEND_URL origin with /mcp/org or returns null", async () => {
    const { cookie } = await staffSession("member");
    expect((await runLoader(cookie)).mcpUrl).toBeNull();
    process.env.MW_PUBLIC_BACKEND_URL = "https://api.example.com";
    // The staff face derives the EMPLOYER entrance: a staff OAuth token
    // authenticates at /mcp/org, never at the candidate /mcp resource.
    expect((await runLoader(cookie)).mcpUrl).toBe("https://api.example.com/mcp/org");
  });

  it("uses one staff page for both tabs with MW_PUBLIC_DOCS_URL or returns two nulls", async () => {
    const { cookie } = await staffSession("member");
    expect((await runLoader(cookie)).docsUrls).toEqual({
      claude: null,
      codex: null,
    });
    process.env.MW_PUBLIC_DOCS_URL = "https://docs.example.com";
    // The employer difference is the URL, not the flow: one manual page
    // (English for this request) serves every client tab.
    const manual = "https://docs.example.com/docs/connect/org";
    expect((await runLoader(cookie)).docsUrls).toEqual({
      claude: manual,
      codex: manual,
    });
  });
});

describe("completion POST", () => {
  it("sets onboarded_at once, preserves the first timestamp on repeat POST and redirects to /org", async () => {
    const { cookie, personId } = await staffSession("member");
    const response = await runAction(cookie);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/org");
    const stamped = await onboardedAtOf(personId);
    expect(stamped).toBeInstanceOf(Date);
    await runAction(cookie);
    expect((await onboardedAtOf(personId))?.getTime()).toBe(stamped?.getTime());
  });

  it("records onboarded_at and follows the supplied destination including its query", async () => {
    const { cookie, personId } = await staffSession("member");
    const job = "/jobs/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11?tab=pipeline";
    const response = await runAction(cookie, `/org/ready?returnTo=${encodeURIComponent(job)}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(job);
    expect(await onboardedAtOf(personId)).toBeInstanceOf(Date);
  });

  it("falls back to /org for invalid or home-only destinations and still sets onboarded_at", async () => {
    for (const value of ["https://evil.example/", "/org/ready"]) {
      const { cookie, personId } = await staffSession("member");
      const response = await runAction(cookie, `/org/ready?returnTo=${encodeURIComponent(value)}`);
      expect(response.headers.get("location"), value).toBe("/org");
      expect(await onboardedAtOf(personId), value).toBeInstanceOf(Date);
    }
  });
});
