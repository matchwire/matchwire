import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  getPublicJobFace,
  jobExternalPublicationChanges,
  jobs,
  jobVersions,
  organizations,
  persons,
  renameOrganization,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { JOB_POSTING_VERSION, type JobPosting, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./job-brief";
import { loader as previewLoader } from "./job-public-preview";

/**
 * With a real database (ADR-0056), the brief route's two internet-listing
 * verbs (`external-grant` / `external-withdraw`) drive the SAME choke the
 * employer's MCP tools drive, under the signed-in staff member's session: the
 * loader carries the section's view, a grant from the form's calendar dates
 * lands as an `actor_kind = 'ui'` history row, a stale version is the 409 the
 * editor's own conflict uses, a market-unpublished posting is the 400 with
 * the section's sentence, a malformed form is the non-leaky 400, and the
 * withdrawal leaves `jobs.published_at` alone.
 */

const POSTING: JobPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: {
    name: "Hiring Company",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { email: "careers@example.com" },
  jobLocations: ["JP-13"],
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: { placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo" },
};

const INVALID = "There is a problem with your submission.";
const CONFLICT = "This job posting was changed somewhere else. Reload the page and try again.";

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
async function staffSession(): Promise<string> {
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

async function seedJob(published: boolean): Promise<string> {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: POSTING.title,
        posting: POSTING,
        publishedAt: published ? new Date() : null,
      })
      .returning(),
  );
  await t.db
    .insert(jobVersions)
    .values({ organizationId, jobId: job.id, version: 1, posting: POSTING });
  return job.id;
}

type ExternalView = {
  permission: { version: number; permissionStatus: string; originalPublishedAt: string | null };
  readiness: { ready: boolean };
  postingVersion: number;
  publishedAt: string | null;
  publicUrl: string;
};

async function runLoader(
  jobId: string,
  cookie: string,
): Promise<{ externalPublication: ExternalView | null }> {
  const request = new Request(`http://localhost:5173/jobs/${jobId}/brief`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, params, context } as never);
    return new Response(null);
  });
  return result as { externalPublication: ExternalView | null };
}

async function runAction(
  jobId: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost:5173/jobs/${jobId}/brief`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, params, context } as never);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const errorOf = (result: unknown): string =>
  ((result as { data?: { error: string } }).data as { error: string }).error;

const nextYear = () => {
  const date = new Date();
  date.setFullYear(date.getFullYear() + 1);
  return date.toISOString().slice(0, 10);
};

const grantFields = (patch: Record<string, string> = {}) => ({
  intent: "external-grant",
  expectedPermissionVersion: "0",
  expectedPostingVersion: "1",
  timeZone: "Asia/Tokyo",
  originalPublishedAt: "2026-09-01",
  validThrough: nextYear(),
  ...patch,
});

describe("two external publication actions on /jobs/:jobId/brief", () => {
  it("loads the view, records UI publication, reflects its status and preserves published_at after revocation (AC4, AC12)", async () => {
    const cookie = await staffSession();
    const jobId = await seedJob(true);

    const before = await runLoader(jobId, cookie);
    expect(before.externalPublication).toMatchObject({
      permission: { version: 0, permissionStatus: "not-permitted", originalPublishedAt: null },
      readiness: { ready: true },
      postingVersion: 1,
      publicUrl: `http://localhost:5173/public/jobs/${jobId}`,
    });
    expect(before.externalPublication?.publishedAt).not.toBeNull();

    const granted = await runAction(jobId, cookie, grantFields());
    expect(granted).toEqual({ ok: true, saved: "externalGranted", changed: true });
    const rows = await t.db
      .select({
        actorKind: jobExternalPublicationChanges.actorKind,
        credentialId: jobExternalPublicationChanges.credentialId,
        clientId: jobExternalPublicationChanges.clientId,
        operation: jobExternalPublicationChanges.operation,
      })
      .from(jobExternalPublicationChanges);
    expect(rows).toEqual([
      { actorKind: "ui", credentialId: null, clientId: null, operation: "grant" },
    ]);

    const after = await runLoader(jobId, cookie);
    expect(after.externalPublication).toMatchObject({
      permission: {
        version: 1,
        permissionStatus: "permitted",
        // 2026-09-01 in Asia/Tokyo, widened to the start of its day.
        originalPublishedAt: "2026-08-31T15:00:00.000000Z",
      },
    });

    // Re-sending the stored permission: changed false, no new row.
    const again = await runAction(
      jobId,
      cookie,
      grantFields({
        expectedPermissionVersion: "1",
        originalPublishedAt: "2026-08-31T15:00:00.000000Z",
      }),
    );
    expect(again).toEqual({ ok: true, saved: "externalGranted", changed: false });

    const publishedBefore = first(
      await t.db.select().from(jobs).where(eq(jobs.id, jobId)),
    ).publishedAt;
    const withdrawn = await runAction(jobId, cookie, {
      intent: "external-withdraw",
      expectedPermissionVersion: "1",
    });
    expect(withdrawn).toEqual({ ok: true, saved: "externalWithdrawn", changed: true });
    expect(first(await t.db.select().from(jobs).where(eq(jobs.id, jobId))).publishedAt).toEqual(
      publishedBefore,
    );
    expect((await runLoader(jobId, cookie)).externalPublication?.permission.permissionStatus).toBe(
      "not-permitted",
    );
  });

  it("returns editor 409 on stale versions and appropriate 400 messages for unpublished jobs or malformed forms (AC7, AC8)", async () => {
    const cookie = await staffSession();
    const jobId = await seedJob(true);

    const stale = await runAction(jobId, cookie, grantFields({ expectedPermissionVersion: "3" }));
    expect(statusOf(stale)).toBe(409);
    expect(errorOf(stale)).toBe(CONFLICT);
    const stalePosting = await runAction(
      jobId,
      cookie,
      grantFields({ expectedPostingVersion: "2" }),
    );
    expect(statusOf(stalePosting)).toBe(409);

    const draft = await seedJob(false);
    const unpublished = await runAction(draft, cookie, grantFields());
    expect(statusOf(unpublished)).toBe(400);
    expect(errorOf(unpublished)).toBe("Publish to the market to list it.");

    const noZone = await runAction(jobId, cookie, grantFields({ timeZone: "" }));
    expect(statusOf(noZone)).toBe(400);
    expect(errorOf(noZone)).toBe(INVALID);
    expect((noZone as { data: object }).data).not.toHaveProperty("field");

    // An EMPTY date is that field's refusal — the
    // deadline first, then the original date; a malformed date stays the
    // shapeless 400 without a field.
    const emptyDeadline = await runAction(jobId, cookie, grantFields({ validThrough: "" }));
    expect(statusOf(emptyDeadline)).toBe(400);
    expect((emptyDeadline as { data: unknown }).data).toEqual({
      error: "Enter the application deadline.",
      field: "validThrough",
    });
    const bothEmpty = await runAction(
      jobId,
      cookie,
      grantFields({ validThrough: " ", originalPublishedAt: "" }),
    );
    expect((bothEmpty as { data: unknown }).data).toEqual({
      error: "Enter the application deadline.",
      field: "validThrough",
    });
    const emptyOriginal = await runAction(jobId, cookie, grantFields({ originalPublishedAt: " " }));
    expect(statusOf(emptyOriginal)).toBe(400);
    expect((emptyOriginal as { data: unknown }).data).toEqual({
      error: "Enter the original listing date.",
      field: "originalPublishedAt",
    });
    const malformed = await runAction(jobId, cookie, grantFields({ validThrough: "2027/03/31" }));
    expect(statusOf(malformed)).toBe(400);
    expect(errorOf(malformed)).toBe(INVALID);
    expect((malformed as { data: object }).data).not.toHaveProperty("field");
    const badVersion = await runAction(
      jobId,
      cookie,
      grantFields({ expectedPermissionVersion: "-1" }),
    );
    expect(statusOf(badVersion)).toBe(400);
    expect(errorOf(badVersion)).toBe(INVALID);

    // A deadline already in the past is the choke's invalid_instant, in the section's words.
    const past = await runAction(jobId, cookie, grantFields({ validThrough: "2020-01-01" }));
    expect(statusOf(past)).toBe(400);
    expect(errorOf(past)).toBe(
      "The original listing date must be today or earlier and the application deadline today or later.",
    );

    expect(await t.db.select().from(jobExternalPublicationChanges)).toEqual([]);
  });
});

async function runPreviewLoader(jobId: string, cookie: string | null): Promise<unknown> {
  const request = new Request(`http://localhost:5173/jobs/${jobId}/public-preview`, {
    headers: cookie === null ? { "accept-language": "en" } : { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    try {
      result = await previewLoader({ request, params, context } as never);
    } catch (thrown) {
      result = thrown;
    }
    return new Response(null);
  });
  return result;
}

describe("/jobs/:jobId/public-preview loader", () => {
  it("shows the current name before permission and agrees with the public job after a rename", async () => {
    const cookie = await staffSession();
    const jobId = await seedJob(true);
    await renameOrganization(t.db, { organizationId }, { name: "Maple Works" });
    expect(await getPublicJobFace(t.db, jobId)).toEqual({ kind: "absent" });
    expect(await runPreviewLoader(jobId, cookie)).toMatchObject({
      view: { hiringOrganization: { name: "Maple Works" } },
    });

    expect(await runAction(jobId, cookie, grantFields())).toMatchObject({ ok: true });
    await renameOrganization(t.db, { organizationId }, { name: "River Works" });
    const face = await getPublicJobFace(t.db, jobId);
    if (face.kind !== "public") throw new Error("Expected a public job");
    expect(face.publication.view.hiringOrganization.name).toBe("River Works");
    const preview = (await runPreviewLoader(jobId, cookie)) as { view: unknown };
    expect(preview.view).toEqual(face.publication.view);
  });

  it("returns the projection for assignees and redirects foreign jobs to /jobs and anonymous users to /org/signin", async () => {
    const cookie = await staffSession();
    const jobId = await seedJob(true);
    const opened = (await runPreviewLoader(jobId, cookie)) as {
      view: { title: string; hiringOrganization: { address?: string } };
      readiness: { ready: boolean };
    };
    expect(opened.view.title).toBe(POSTING.title);
    expect(opened.view.hiringOrganization.address).toBe(POSTING.hiringOrganization.address);
    expect(opened.readiness.ready).toBe(true);
    expect(Object.hasOwn(opened.view, "schemaVersion")).toBe(false);

    const other = first(
      await t.db.insert(organizations).values({ name: "Other Company" }).returning(),
    ).id;
    const foreign = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: other,
          title: POSTING.title,
          posting: POSTING,
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    const refused = (await runPreviewLoader(foreign, cookie)) as Response;
    expect(refused).toBeInstanceOf(Response);
    expect(refused.status).toBe(302);
    expect(refused.headers.get("location")).toBe("/jobs");

    const anonymous = (await runPreviewLoader(jobId, null)) as Response;
    expect(anonymous).toBeInstanceOf(Response);
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toMatch(/^\/org\/signin/);
  });
});
