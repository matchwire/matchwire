import { randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { loader } from "./candidates-count";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), the live-count endpoint uses the same staff
 * gate and facet aggregate as candidate discovery. Malformed facets return a
 * typed 400 rather than a server error.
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

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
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

describe("/candidates/count", () => {
  it("unauthenticated → the /candidates gate's redirect to /org/signin (no count leaks)", async () => {
    const thrown = await thrownBy(loader(argsFor("http://localhost/candidates/count")));
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("Location")).toBe(
      "/org/signin?returnTo=%2Fcandidates%2Fcount",
    );
  });

  it("authenticated: returns { count } for the facet combination via the shared aggregate", async () => {
    const cookie = await staffCookie();
    await t.db.insert(persons).values([
      {
        name: "Candidate A",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Candidate A" },
          skills: [{ name: "TypeScript", provenance: "provided" }],
        },
      },
      {
        name: "Candidate B",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Candidate B" },
          skills: [{ name: "Rust", provenance: "provided" }],
        },
      },
    ]);

    const filtered = await loader(
      argsFor("http://localhost/candidates/count?skills=typescript", cookie),
    );
    expect(filtered).toEqual({ count: 1 });

    // No facets counts the organization corpus except the signed-in viewer.
    const unfiltered = await loader(argsFor("http://localhost/candidates/count", cookie));
    expect(unfiltered).toEqual({ count: 3 });
  });

  it("malformed params → typed 400, never a 500", async () => {
    const cookie = await staffCookie();
    const thrown = await thrownBy(
      loader(argsFor("http://localhost/candidates/count?desiredSalary=JPY:..", cookie)),
    );
    const status = (thrown as { init?: { status?: number } }).init?.status;
    expect(status).toBe(400);
  });
});
