import { randomUUID } from "node:crypto";
import {
  candidateAuthUsers,
  closeDb,
  organizations,
  orgMemberships,
  persons,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-settings-data";

/**
 * The settings modal's data wire: the loader hands the deletion question
 * its display name plus whether the person keeps an organization seat; the
 * action goes through the candidate door `deleteCandidateAccount`
 * (ADR-0219) — a seat holder's candidate account closes and the person
 * stays, anyone else erases whole — and either way success destroys the
 * candidate session and redirects to `/signin` (a fetcher submission
 * follows that redirect); any other verb is refused. Cross-table sweep
 * invariants are pinned in `@matchwire/db`'s
 * `erase-person.integration.test.ts`; this suite pins route dispatch and
 * response mapping.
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
let organizationId: string;

beforeEach(async () => {
  await truncateAll(t.db);
  const [organization] = await t.db
    .insert(organizations)
    .values({ name: "organization A" })
    .returning({ id: organizations.id });
  if (organization === undefined) throw new Error("organization seed failed");
  organizationId = organization.id;
});

/** Give the candidate an organization seat too: a staff login plus the organization's SOLE admin membership. */
async function grantSoleAdminSeat(personId: string, email: string): Promise<void> {
  await t.db
    .insert(staffAuthUsers)
    .values({ organizationId, personId, name: "Taro Dual", email: `staff-${email}` });
  await t.db.insert(orgMemberships).values({ organizationId, personId, role: "admin" });
}

const jaHeaders = (cookie?: string): HeadersInit => ({
  "accept-language": "en",
  ...(cookie === undefined ? {} : { cookie }),
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string; email: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: jaHeaders() }),
    { email, password: "correct horse battery" },
  );
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id, email };
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(cookie?: string): Promise<{ result?: unknown; thrown?: Response }> {
  const request = new Request("http://localhost/api/settings-data", {
    headers: jaHeaders(cookie),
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
  cookie: string,
  fields: Record<string, string>,
): Promise<{ result?: unknown; thrown?: Response }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/settings-data", {
    method: "POST",
    body: form,
    headers: jaHeaders(cookie),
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
const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;

describe("/api/settings-data loader", () => {
  it("sends unauthenticated candidates to /signin", async () => {
    const { thrown } = await runLoader();
    expect(thrown).toBeInstanceOf(Response);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toContain("/signin");
  });

  it("uses email for the deletion prompt without a profile name", async () => {
    const { cookie, email } = await candidateSession();
    const { result } = await runLoader(cookie);
    expect(result).toEqual({ name: email, keepsOrganizationSeat: false });
  });

  it("returns keepsOrganizationSeat for staff so the tab explains account closure", async () => {
    const { cookie, personId, email } = await candidateSession();
    await grantSoleAdminSeat(personId, email);
    const { result } = await runLoader(cookie);
    expect(result).toEqual({ name: email, keepsOrganizationSeat: true });
  });

  it("returns the display name for deletion when present", async () => {
    const { cookie, personId } = await candidateSession();
    await t.db
      .update(persons)
      .set({
        name: "Taro Candidate",
        resume: sql`jsonb_set(resume, '{basics,name}', to_jsonb('Taro Candidate'::text))`,
      })
      .where(eq(persons.id, personId));
    const { result } = await runLoader(cookie);
    expect(result).toEqual({ name: "Taro Candidate", keepsOrganizationSeat: false });
  });
});

describe("/api/settings-data action", () => {
  it("redirects to /signin with a sign-out cookie after erasure", async () => {
    const { cookie, personId } = await candidateSession();
    const { thrown } = await runAction(cookie, { _action: "erase" });
    expect(thrown).toBeInstanceOf(Response);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toBe("/signin");
    expect(thrown?.headers.getSetCookie().length ?? 0).toBeGreaterThan(0);
    // The person row is gone through the choke — zero survivors of the id.
    const rows = await t.db
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, personId));
    expect(rows).toHaveLength(0);
  });

  it("lets sole organization admins close their candidate account and removes candidate sign-in", async () => {
    const { cookie, personId, email } = await candidateSession();
    await grantSoleAdminSeat(personId, email);
    const { thrown } = await runAction(cookie, { _action: "erase" });
    expect(thrown).toBeInstanceOf(Response);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toBe("/signin");
    expect(
      await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.personId, personId)),
    ).toHaveLength(0);
    // The dead candidate cookie no longer opens the tab.
    const again = await runLoader(cookie);
    expect(again.thrown?.status).toBe(302);
    expect(again.thrown?.headers.get("location")).toContain("/signin");
  });

  it("rejects unknown erasure actions with 400", async () => {
    const { cookie } = await candidateSession();
    const bad = await runAction(cookie, { intent: "change-password" });
    expect(statusOf(bad.result)).toBe(400);
    expect(typeof dataOf(bad.result).error).toBe("string");
  });
});
