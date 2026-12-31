import { randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { action, loader } from "./api-certifications";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), both realms read the harvested
 * certificate-name aggregate through the same choke point — the `/api/skills`
 * twin. Anonymous callers cannot enumerate terms, sub-threshold terms stay
 * invisible, the query carries the ADR-0153 SHORT ceiling, limits are
 * bounded, and non-GET requests receive a machine-readable method refusal.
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
  // Aggregate seed: one term at the k-threshold, one just below it.
  await t.db.execute(sql`
    INSERT INTO cert_terms (normalized, display, person_count) VALUES
      (mw_normalize_skill_term('AWS Certified Solutions Architect'), 'AWS Certified Solutions Architect', 3),
      (mw_normalize_skill_term('AWS Certified DevOps Engineer'), 'AWS Certified DevOps Engineer', 2)
  `);
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateCookie(): Promise<string> {
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email: `cand-${randomUUID()}@example.com`,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return cookieOf(result.headers);
}

async function staffCookie(): Promise<string> {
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
  return cookieOf(signedIn.headers);
}

function argsFor(url: string, cookie?: string) {
  return {
    request: new Request(url, cookie === undefined ? undefined : { headers: { cookie } }),
    params: {},
    context: {},
  } as Parameters<typeof loader>[0];
}

async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (thrown) {
    return thrown;
  }
  throw new Error("expected the loader to throw");
}

type LoaderData = { hits: Array<{ display: string }> };

describe("/api/certifications", () => {
  it("unauthenticated → 401 (no aggregate for the anonymous)", async () => {
    const thrown = await thrownBy(loader(argsFor("http://localhost/api/certifications?q=aws")));
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(401);
  });

  it("candidate session: sub-threshold terms are invisible, counts never returned", async () => {
    const cookie = await candidateCookie();
    const result = (await loader(argsFor("http://localhost/api/certifications?q=aws", cookie))) as
      | LoaderData
      | undefined;
    expect(result?.hits).toEqual([{ display: "AWS Certified Solutions Architect" }]);
  });

  it("staff session: the same endpoint serves the employer realm too", async () => {
    const cookie = await staffCookie();
    const result = (await loader(
      argsFor("http://localhost/api/certifications?q=aws", cookie),
    )) as LoaderData;
    expect(result.hits).toEqual([{ display: "AWS Certified Solutions Architect" }]);
  });

  it("empty / whitespace-only q → { hits: [] } (choke-point short-circuit)", async () => {
    const cookie = await candidateCookie();
    expect(await loader(argsFor("http://localhost/api/certifications", cookie))).toEqual({
      hits: [],
    });
    expect(await loader(argsFor("http://localhost/api/certifications?q=%20%20", cookie))).toEqual({
      hits: [],
    });
  });

  it("q over the SHORT ceiling (256) → machine-readable 400", async () => {
    const cookie = await candidateCookie();
    const q = "a".repeat(257);
    const thrown = await thrownBy(
      loader(argsFor(`http://localhost/api/certifications?q=${q}`, cookie)),
    );
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(400);
  });

  it("limit clamps to 1..20 and non-numeric falls back to the default", async () => {
    const cookie = await candidateCookie();
    await t.db.execute(sql`
      INSERT INTO cert_terms (normalized, display, person_count)
      VALUES (mw_normalize_skill_term('AWS SAP'), 'AWS SAP', 4)
    `);
    const one = (await loader(
      argsFor("http://localhost/api/certifications?q=aws&limit=1", cookie),
    )) as LoaderData;
    expect(one.hits).toHaveLength(1);
    const zero = (await loader(
      argsFor("http://localhost/api/certifications?q=aws&limit=0", cookie),
    )) as LoaderData;
    expect(zero.hits).toHaveLength(1);
    const invalid = (await loader(
      argsFor("http://localhost/api/certifications?q=aws&limit=abc", cookie),
    )) as LoaderData;
    expect(invalid.hits.length).toBeGreaterThanOrEqual(2);
  });

  it("POST → machine-readable 405 with Allow: GET", async () => {
    const response = await action();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });
});
