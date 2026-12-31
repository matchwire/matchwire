import { randomUUID } from "node:crypto";
import {
  orgMemberships,
  saveJobPeople,
  setJobAssigneeOnly,
  publishJobPosting,
  closeDb,
  createStaffInvitation,
  disclosureEvents,
  getDb,
  impressions,
  organizations,
  persons,
  saveCompanyProfile,
  saveJobBrief,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { COMPANY_PROFILE_VERSION, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import type { JobReferenceData } from "../lib/job-reference";
import { PUBLISHABLE_POSTING } from "../testing/derived-filled-job";
import { loader } from "./job-reference";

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

/** Invite + accept + sign in one staff member of `organizationId`; returns the cookie. */
async function staffSession(role: "member" | "evaluator" = "member"): Promise<{ cookie: string }> {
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
  return { cookie: cookieOf(signedIn.headers) };
}

async function runLoader(jobId: string, cookie: string): Promise<unknown> {
  const request = new Request(`http://localhost/jobs/${jobId}/reference`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, params, context } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const dataOf = (result: unknown): JobReferenceData =>
  (result as { data?: JobReferenceData }).data ?? (result as JobReferenceData);

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

/** A published job in `orgId` (defaults to the viewer's organization). */
async function publishedJob(orgId: string = organizationId): Promise<string> {
  const { jobId } = await createPosting({ organizationId: orgId }, PUBLISHABLE_POSTING);
  // Fixture bootstrap: normal jobs pass the null-person staff arm.
  await publishJobPosting(
    getDb(),
    { organizationId: orgId },
    { side: "staff", personId: null },
    {
      jobId,
      expectedVersion: 1,
    },
  );
  return jobId;
}

describe("reference data without tracking writes", () => {
  it("returns posting, organizationName, companyIntro, four brief fields and briefVersion without impressions or disclosures", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedJob();
    await saveCompanyProfile(
      getDb(),
      { organizationId },
      {
        profile: { schemaVersion: COMPANY_PROFILE_VERSION, intro: "## About us\nA quiet company" },
      },
    );
    await saveJobBrief(
      getDb(),
      { organizationId },
      {
        jobId,
        brief: {
          meetCriteria: "Experience running distributed systems",
          declineCriteria: null,
          salaryLatitude: "Up to 9.5 million yen",
          talkingPoints: "Rotating on-call schedule",
        },
      },
    );
    const impressionsBefore = await t.db.select().from(impressions);
    const disclosureBefore = await t.db.select().from(disclosureEvents);

    const result = await runLoader(jobId, cookie);

    expect(statusOf(result)).toBeUndefined();
    const { view } = dataOf(result);
    expect(view?.posting.title).toBe("Internal Helpdesk");
    expect(view?.organizationName).toBe("Hiring Company");
    expect(view?.companyIntro).toContain("A quiet company");
    expect(view?.brief).toEqual({
      meetCriteria: "Experience running distributed systems",
      declineCriteria: null,
      salaryLatitude: "Up to 9.5 million yen",
      talkingPoints: "Rotating on-call schedule",
    });
    expect(view?.briefVersion).toBe(1);
    // The reference read is record-free: strict row equality, not just counts.
    expect(await t.db.select().from(impressions)).toEqual(impressionsBefore);
    expect(await t.db.select().from(disclosureEvents)).toEqual(disclosureBefore);
  });

  it("returns 200 with null brief and version before brief creation", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedJob();

    const result = await runLoader(jobId, cookie);

    expect(statusOf(result)).toBeUndefined();
    const { view } = dataOf(result);
    expect(view?.posting.title).toBe("Internal Helpdesk");
    expect(view?.brief).toBeNull();
    expect(view?.briefVersion).toBeNull();
  });
});

describe("uniform 404 for inaccessible jobs", () => {
  it("returns an unthrown 404 with null view for unpublished jobs", async () => {
    const { cookie } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);

    const result = await runLoader(jobId, cookie);

    expect(statusOf(result)).toBe(404);
    expect(dataOf(result).view).toBeNull();
  });

  it("returns identical 404 responses for published foreign jobs, missing ids and malformed ids", async () => {
    const { cookie } = await staffSession();
    const otherOrganizationId = first(
      await t.db
        .insert(organizations)
        .values({ name: "Separate Company", requireStaffTwoFactor: false })
        .returning(),
    ).id;
    const foreignJobId = await publishedJob(otherOrganizationId);

    for (const jobId of [foreignJobId, randomUUID(), "not-a-uuid"]) {
      const result = await runLoader(jobId, cookie);
      expect(statusOf(result)).toBe(404);
      expect(dataOf(result).view).toBeNull();
    }
  });

  it("returns the same 404 to unassigned users for restricted jobs (ADR-0149)", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedJob();
    const owner = first(
      await t.db
        .insert(persons)
        .values({
          name: "Confidential Staff",
          email: `owner-${randomUUID()}@example.com`,
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Confidential Staff" },
          },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: owner.id, role: "member" });
    await saveJobPeople(
      getDb(),
      { organizationId },
      {
        jobId,
        actorPersonId: owner.id,
        people: { owners: [owner.id], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      getDb(),
      { organizationId },
      {
        jobId,
        assigneeOnly: true,
        actorPersonId: owner.id,
      },
    );

    const result = await runLoader(jobId, cookie);
    expect(statusOf(result)).toBe(404);
    expect(dataOf(result).view).toBeNull();
  });
});

describe("access checks", () => {
  it("throws typed 403 for evaluators", async () => {
    const { cookie } = await staffSession("evaluator");
    const jobId = await publishedJob();

    const thrown = await thrownBy(() => runLoader(jobId, cookie));

    expect(statusOf(thrown)).toBe(403);
  });

  it("redirects unauthenticated users to /org/signin", async () => {
    const jobId = await publishedJob();

    const thrown = await thrownBy(() => runLoader(jobId, ""));

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toContain("/org/signin");
  });
});
