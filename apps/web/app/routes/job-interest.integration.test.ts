import { randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { action, loader } from "./job-interest";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * The retired interest panel is a staff-gated permanent redirect into the job
 * room — GET and POST alike, no copy anywhere (D4). The room's mutual band is
 * the panel's successor surface; the realm posture is unchanged.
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

/** Invite + accept + sign in one staff member; returns their cookie. */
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
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  return cookieOf(signedIn.headers);
}

const JOB_ID = "11111111-1111-4111-8111-111111111111";

function args(method: "GET" | "POST", cookie: string) {
  return {
    request: new Request(`http://localhost/jobs/${JOB_ID}/interest`, {
      method,
      headers: { cookie },
    }),
    params: { jobId: JOB_ID },
    context: {},
  } as unknown as Parameters<typeof loader>[0];
}

describe("/jobs/:jobId/interest → 301", () => {
  it("GET: 301 to the job room — no copy, no panel", async () => {
    const cookie = await staffCookie();
    const response = await loader(args("GET", cookie));
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`/jobs/${JOB_ID}`);
  });

  it("POST: the action mirrors the same 301 — no legacy mutation endpoint remains", async () => {
    const cookie = await staffCookie();
    const response = await action(args("POST", cookie) as unknown as Parameters<typeof action>[0]);
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`/jobs/${JOB_ID}`);
  });
});
