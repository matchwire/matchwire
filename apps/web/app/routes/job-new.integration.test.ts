import { randomUUID } from "node:crypto";
import {
  changeOrgMemberRole,
  closeDb,
  createOrgImportSources,
  createStaffInvitation,
  getDb,
  getJobBriefRecord,
  getJobPeople,
  notificationDeliveries,
  getJobPosting,
  jobBriefCriteria,
  jobBriefs,
  jobStaffAssignments,
  orgMemberships,
  setJobAssigneeOnly,
  jobs,
  listOrgImportSources,
  organizations,
  persons,
  removeOrgMember,
  saveJobBrief,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  JOB_DESCRIPTION_MAX_LENGTH,
  JOB_POSTING_VERSION,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { appendImportFiles } from "../lib/import-documents";
import * as postings from "../jobs.server";
import { recordPostingCommits } from "../testing/job-posting-commits";
import { action } from "./job-new";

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

async function staffSession(): Promise<{ cookie: string; personId: string }> {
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
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

async function runAction(
  cookie: string,
  fields: Record<string, string> | FormData,
  locale?: string,
): Promise<unknown> {
  let form: FormData;
  if (fields instanceof FormData) {
    form = fields;
  } else {
    form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
  }
  const request = new Request("http://localhost/jobs/new", {
    method: "POST",
    body: form,
    headers: { cookie, ...(locale === undefined ? {} : { "accept-language": locale }) },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({
      request,
      params: {},
      context,
    } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

function jobIdFrom(location: string): string {
  const match = /^\/jobs\/([0-9a-f-]{36})/.exec(location);
  if (match?.[1] === undefined) throw new Error(`unexpected location ${location}`);
  return match[1];
}

const MINIMAL_DRAFT = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  // The client always sends a hiring organization, but the server owns its name.
  hiringOrganization: { name: "Forged client name" },
};

const PUBLISHABLE_DRAFT = jobPostingSchema.parse({
  ...MINIMAL_DRAFT,
  hiringOrganization: { name: "placeholder" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Tokyo headquarters",
    placeOfWorkChangeScope: "Company-designated locations",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: false },
    workingHours: {
      start: "09:00",
      end: "18:00",
      breakMinutes: 60,
      overtime: false,
      holidays: "Weekends and public holidays",
    },
    socialInsurance: ["health_insurance"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

function briefJobId(result: Response) {
  expect(result.status).toBe(302);
  const location = result.headers.get("location") ?? "";
  expect(location).toMatch(/\/brief$/);
  const jobId = jobIdFrom(location);
  return jobId;
}

describe("/jobs/new", () => {
  it("checks the authenticated request before writing and keeps the draft even on a check failure", async () => {
    const { cookie, personId } = await staffSession();
    const lookup = vi.spyOn(postings, "viewerOrganizationName");
    const create = vi.spyOn(postings, "createPosting");
    onTestFinished(() => {
      lookup.mockRestore();
      create.mockRestore();
    });
    const matches: boolean[] = [];
    const { calls } = await recordPostingCommits((request, who, org) => {
      matches.push(
        lookup.mock.calls.length === 0 &&
          create.mock.calls.length === 0 &&
          who === personId &&
          org === organizationId &&
          request.headers.get("cookie") === cookie,
      );
      throw new Error("unavailable");
    });
    const result = (await runAction(cookie, {
      intent: "create",
      posting: JSON.stringify(MINIMAL_DRAFT),
    })) as Response;
    const jobId = briefJobId(result);
    expect(lookup).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    expect(matches).toEqual([true]);
    expect(calls).toMatchObject([
      { event: "created", source: "ui", jobId, personId, organizationId },
    ]);
  });
  it("pairs each concurrent creator's two events with only their pending preparation", async () => {
    const users = [await staffSession(), await staffSession()];
    const { calls, prepared } = await recordPostingCommits();
    await Promise.all(
      users.map(async ({ cookie, personId }) => {
        const result = (await runAction(cookie, {
          intent: "create-publish",
          posting: JSON.stringify(PUBLISHABLE_DRAFT),
          personId: "ignored",
          source: "ignored",
          organizationId: "ignored",
        })) as Response;
        const jobId = jobIdFrom(result.headers.get("location") ?? "");
        const own = calls.filter((f) => f.jobId === jobId);
        expect(own).toMatchObject(
          ["created", "published"].map((event) => ({
            jobId,
            organizationId,
            personId,
            event,
            source: "ui",
          })),
        );
        for (const fact of own) expect(fact.operation).toBe(prepared.get(personId));
      }),
    );
    expect(new Set(prepared.values()).size).toBe(2);
    for (const operation of prepared.values()) expect(Reflect.ownKeys(operation)).toEqual([]);
  });
  it("rejects missing titles with a localized 400 required message without creating a job", async () => {
    const { cookie } = await staffSession();
    const withoutTitle: Partial<typeof MINIMAL_DRAFT> = { ...MINIMAL_DRAFT };
    delete withoutTitle.title;
    const result = await runAction(
      cookie,
      {
        intent: "create",
        posting: JSON.stringify(withoutTitle),
        people: JSON.stringify({ owners: [], interviewers: [] }),
      },
      "en",
    );

    expect(dataStatusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({
      fieldErrors: [{ path: "title", message: "Please fill in this field." }],
    });
    expect(await t.db.select().from(jobs)).toHaveLength(0);
  });

  it("rejects overlong descriptions with 400 and the numeric limit without creating a job (ADR-0153)", async () => {
    const { cookie } = await staffSession();
    const oversized = {
      ...MINIMAL_DRAFT,
      description: "a".repeat(JOB_DESCRIPTION_MAX_LENGTH + 1),
    };
    const result = await runAction(
      cookie,
      {
        intent: "create",
        posting: JSON.stringify(oversized),
        people: JSON.stringify({ owners: [], interviewers: [] }),
      },
      "en",
    );

    expect(dataStatusOf(result)).toBe(400);
    // The LENGTH copy, never "required": the write boundary rejects instead
    // of truncating, and the ceiling number reaches the browser response.
    expect(dataOf(result)).toEqual({
      fieldErrors: [
        {
          path: "description",
          message: `Keep this field within ${JOB_DESCRIPTION_MAX_LENGTH} characters.`,
        },
      ],
    });
    expect(await t.db.select().from(jobs)).toHaveLength(0);
  });

  it("assigns the creator, uses the server-managed employer name and opens the new draft brief", async () => {
    const { cookie, personId } = await staffSession();
    const result = (await runAction(cookie, {
      intent: "create",
      posting: JSON.stringify(MINIMAL_DRAFT),
      people: JSON.stringify({ owners: [], interviewers: [] }),
    })) as Response;
    expect(result).toBeInstanceOf(Response);
    const jobId = briefJobId(result);

    const record = await getJobPosting(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      jobId,
    );
    expect(record?.posting.hiringOrganization.name).toBe("Hiring Company");
    expect(record?.publishedAt).toBeNull();

    const people = await getJobPeople(getDb(), { organizationId }, jobId);
    expect(people.owners.map((owner) => owner.personId)).toEqual([personId]);
  });

  it("rolls back a failed creation and publishes once on retry", async () => {
    const { cookie, personId } = await staffSession();
    const submit = () =>
      runAction(cookie, {
        intent: "create-publish",
        posting: JSON.stringify({ ...PUBLISHABLE_DRAFT, skills: ["Excel"] }),
      });
    const { calls } = await recordPostingCommits();
    const notifications = () =>
      t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.kind, "job_published"));
    await t.db.execute(
      sql`ALTER TABLE job_skill_terms ADD CONSTRAINT stop_publish CHECK (false) NOT VALID`,
    );
    try {
      await expect(submit()).rejects.toMatchObject({
        cause: { message: expect.stringContaining("stop_publish") },
      });
    } finally {
      await t.db.execute(sql`ALTER TABLE job_skill_terms DROP CONSTRAINT stop_publish`);
    }

    expect(await t.db.select().from(jobs)).toEqual([]);
    expect(calls).toEqual([]);
    expect(await notifications()).toEqual([]);
    const result = (await submit()) as Response;
    const jobId = jobIdFrom(result.headers.get("location") ?? "");
    expect(await t.db.select().from(jobs)).toMatchObject([
      { id: jobId, publishedAt: expect.any(Date) },
    ]);
    expect(calls).toMatchObject([
      { event: "created", jobId, personId },
      {
        event: "published",
        jobId,
        personId,
        jobPublication: "first",
        organizationPublication: "first",
      },
    ]);
    expect(calls[0]?.transactionId).toBe(calls[1]?.transactionId);
    expect(calls[0]?.operation).toBe(calls[1]?.operation);
    expect(await notifications()).toMatchObject([{ subjectRef: jobId }]);
  });

  it("creates and publishes directly to the room", async () => {
    const { cookie } = await staffSession();
    const result = (await runAction(cookie, {
      intent: "create-publish",
      posting: JSON.stringify(PUBLISHABLE_DRAFT),
      people: JSON.stringify({ owners: [], interviewers: [] }),
    })) as Response;
    expect(result.status).toBe(302);
    const location = result.headers.get("location") ?? "";
    expect(location).not.toMatch(/\/brief$/);
    const jobId = jobIdFrom(location);

    const [job] = await t.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.publishedAt).not.toBeNull();
  });

  it("keeps an incomplete publication as a draft and opens the brief after statutory validation", async () => {
    const { cookie, personId } = await staffSession();
    const { calls } = await recordPostingCommits();
    const result = (await runAction(cookie, {
      intent: "create-publish",
      posting: JSON.stringify(MINIMAL_DRAFT),
      people: JSON.stringify({ owners: [], interviewers: [] }),
    })) as Response;
    const jobId = briefJobId(result);
    expect(calls).toMatchObject([
      { event: "created", source: "ui", jobId, organizationId, personId },
    ]);
    const [job] = await t.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.publishedAt).toBeNull();
  });
});

describe("import rail registration on /jobs/new", () => {
  it("register-imports creates a draft, associates sources and opens the brief", async () => {
    const { cookie, personId } = await staffSession();
    const { calls, prepared } = await recordPostingCommits();
    const result = (await runAction(cookie, {
      _action: "register-imports",
      url: "https://example.com/careers/accountant",
    })) as Response;
    expect(result).toBeInstanceOf(Response);
    const jobId = briefJobId(result);

    expect(calls).toMatchObject([
      { event: "created", source: "import", jobId, organizationId, personId },
    ]);
    expect(calls[0]?.operation).toBe(prepared.get(personId));
    // The localized placeholder satisfies the contract while leaving employment
    // type unset for imported material to determine.
    const record = await getJobPosting(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      jobId,
    );
    expect(record?.publishedAt).toBeNull();
    expect(record?.posting.title).toBe("Untitled job");
    expect(record?.posting.description).toBe("To be written from the imported content.");
    expect(jobPostingSchema.parse(record?.posting)).toBeTruthy();
    expect(record?.posting.employmentType).toBeUndefined();
    expect(record?.posting.hiringOrganization.name).toBe("Hiring Company");

    // Imported drafts use the same creator-as-owner default.
    const people = await getJobPeople(getDb(), { organizationId }, jobId);
    expect(people.owners.map((owner) => owner.personId)).toEqual([personId]);

    // Register the source against the created job, then continue through the ordinary brief flow.
    const sources = await listOrgImportSources(getDb(), { organizationId }, { jobId });
    expect(sources).toHaveLength(1);
    expect(sources[0]?.label).toBe("https://example.com/careers/accountant");
  });

  it("rejects empty imports with 400 without orphaning drafts", async () => {
    const { cookie } = await staffSession();
    const result = await runAction(cookie, { _action: "register-imports" });
    expect(dataStatusOf(result)).toBe(400);
    expect(await t.db.select().from(jobs)).toHaveLength(0);
  });

  // Validate before createPosting so a rejected batch leaves no untitled draft,
  // even when valid and invalid URLs are mixed.
  it("rejects imports containing invalid URLs with 400 without creating drafts", async () => {
    const { cookie } = await staffSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append("url", "https://example.com/careers/accountant");
    form.append("url", "not-a-url");
    const { calls, prepared } = await recordPostingCommits();
    const result = await runAction(cookie, form);
    expect(calls).toEqual([]);
    expect(prepared.size).toBe(0);
    expect(dataStatusOf(result)).toBe(400);
    expect(await t.db.select().from(jobs)).toHaveLength(0);
    expect(await listOrgImportSources(getDb(), { organizationId }, { jobId: null })).toHaveLength(
      0,
    );
  });

  it("rejects unsupported files with 400 without creating drafts", async () => {
    const { cookie } = await staffSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    appendImportFiles(form, [new File(["plain text"], "resume.txt", { type: "text/plain" })]);
    const result = await runAction(cookie, form);
    expect(dataStatusOf(result)).toBe(400);
    expect(await t.db.select().from(jobs)).toHaveLength(0);
  });
});

const dataStatusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;

describe("duplicating jobs on /jobs/new", () => {
  async function seedSourceJob(cookie: string, personId: string): Promise<string> {
    const created = (await runAction(cookie, {
      intent: "create",
      posting: JSON.stringify(PUBLISHABLE_DRAFT),
      people: JSON.stringify({ owners: [personId], interviewers: [] }),
    })) as Response;
    return jobIdFrom(created.headers.get("location") ?? "");
  }

  it("copies posting, owners and brief and opens the unpublished draft brief", async () => {
    const { cookie, personId } = await staffSession();
    const { calls } = await recordPostingCommits();
    const sourceJobId = await seedSourceJob(cookie, personId);
    await saveJobBrief(
      getDb(),
      { organizationId },
      {
        jobId: sourceJobId,
        brief: {
          meetCriteria: "Handled monthly closing independently",
          declineCriteria: null,
          salaryLatitude: "500,000 yen above the limit",
          talkingPoints: null,
        },
      },
    );
    // The source carries an import row; the copy must not inherit it.
    await createOrgImportSources(
      getDb(),
      { organizationId },
      {
        jobId: sourceJobId,
        sources: [{ kind: "url", ref: "https://example.com/jd", label: "jd" }],
      },
    );

    const result = (await runAction(cookie, {
      _action: "duplicate-job",
      sourceJobId,
    })) as Response;
    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    const location = result.headers.get("location") ?? "";
    expect(location).toMatch(/\/brief$/);
    const newJobId = jobIdFrom(location);
    expect(newJobId).not.toBe(sourceJobId);
    expect(calls).toMatchObject(
      [sourceJobId, newJobId].map((jobId) => ({
        jobId,
        organizationId,
        personId,
        event: "created",
        source: "ui",
      })),
    );
    expect(calls[0]?.operation).not.toBe(calls[1]?.operation);

    const record = await getJobPosting(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      newJobId,
    );
    // The middleware resolves the default locale (en) without a cookie.
    expect(record?.posting.title).toBe("Copy of Accounting staff");
    expect(record?.posting.description).toBe(PUBLISHABLE_DRAFT.description);
    expect(record?.posting.laborConditions).toEqual(PUBLISHABLE_DRAFT.laborConditions);
    expect(record?.version).toBe(1);
    expect(record?.publishedAt).toBeNull();

    const people = await getJobPeople(getDb(), { organizationId }, newJobId);
    expect(people.owners.map((owner) => owner.personId)).toEqual([personId]);

    const briefRecord = await getJobBriefRecord(getDb(), { organizationId }, newJobId);
    expect(briefRecord?.version).toBe(1);
    expect(briefRecord?.brief.meetCriteria).toBe("Handled monthly closing independently");
    expect(briefRecord?.brief.salaryLatitude).toBe("500,000 yen above the limit");

    // Not copied: import sources and derived criteria stay with the source.
    expect(await listOrgImportSources(getDb(), { organizationId }, { jobId: newJobId })).toEqual(
      [],
    );
    expect(
      await t.db.select().from(jobBriefCriteria).where(eq(jobBriefCriteria.jobId, newJobId)),
    ).toEqual([]);
  });

  it("rolls back the entire restricted copy when recording brief history fails", async () => {
    const { cookie, personId } = await staffSession();
    const sourceJobId = await seedSourceJob(cookie, personId);
    const context = { organizationId };
    await setJobAssigneeOnly(getDb(), context, {
      jobId: sourceJobId,
      actorPersonId: personId,
      assigneeOnly: true,
    });
    await saveJobBrief(getDb(), context, {
      jobId: sourceJobId,
      brief: {
        meetCriteria: "Monthly close",
        declineCriteria: null,
        salaryLatitude: null,
        talkingPoints: null,
      },
    });
    const original = await t.db.select().from(jobs);
    const brief = await getJobBriefRecord(getDb(), context, sourceJobId);
    const { calls } = await recordPostingCommits();
    const submit = () => runAction(cookie, { _action: "duplicate-job", sourceJobId });
    await t.db.execute(
      sql`ALTER TABLE job_brief_versions ADD CONSTRAINT stop_copy CHECK (false) NOT VALID`,
    );
    try {
      await expect(submit()).rejects.toMatchObject({
        cause: { message: expect.stringContaining("stop_copy") },
      });
    } finally {
      await t.db.execute(sql`ALTER TABLE job_brief_versions DROP CONSTRAINT stop_copy`);
    }
    expect(await t.db.select().from(jobs)).toEqual(original);
    expect(await getJobBriefRecord(getDb(), context, sourceJobId)).toEqual(brief);
    expect(calls).toEqual([]);
    expect(
      await t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.kind, "job_published")),
    ).toEqual([]);
    const jobId = briefJobId((await submit()) as Response);
    expect(await getJobPosting(getDb(), context, { side: "staff", personId }, jobId)).toMatchObject(
      { assigneeOnly: true, version: 1, publishedAt: null },
    );
    expect(calls).toMatchObject([{ event: "created", jobId, personId }]);
  });

  it("assigns the creator when a copied owner has become an evaluator", async () => {
    const owner = await staffSession();
    const sourceJobId = await seedSourceJob(owner.cookie, owner.personId);
    await t.db
      .update(orgMemberships)
      .set({ role: "evaluator" })
      .where(eq(orgMemberships.personId, owner.personId));
    expect(await getJobPeople(getDb(), { organizationId }, sourceJobId)).toMatchObject({
      owners: [{ personId: owner.personId }],
    });
    const { cookie, personId } = await staffSession();
    const jobId = briefJobId(
      (await runAction(cookie, { _action: "duplicate-job", sourceJobId })) as Response,
    );
    expect(await getJobPeople(getDb(), { organizationId }, jobId)).toMatchObject({
      owners: [{ personId }],
    });
  });

  it("refuses the copy without creating a draft when the fallback owner loses membership", async () => {
    const owner = await staffSession();
    const sourceJobId = await seedSourceJob(owner.cookie, owner.personId);
    await changeOrgMemberRole(
      getDb(),
      { organizationId },
      { personId: owner.personId, role: "evaluator" },
    );
    const { cookie, personId } = await staffSession();
    const original = await t.db.select().from(jobs);
    const { calls } = await recordPostingCommits();
    // Revoke the creator's membership after the route's full-staff check.
    const duplicate = postings.duplicatePosting;
    const copy = vi
      .spyOn(postings, "duplicatePosting")
      .mockImplementationOnce(async (context, input) => {
        await removeOrgMember(getDb(), context, { personId });
        return duplicate(context, input);
      });
    onTestFinished(() => copy.mockRestore());

    const result = await runAction(cookie, { _action: "duplicate-job", sourceJobId, _panel: "1" });

    expect(dataStatusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({ error: expect.any(String) });
    expect(await t.db.select().from(jobs)).toEqual(original);
    expect(calls).toEqual([]);
  });

  it("assigns the creator when no original owners remain eligible", async () => {
    const { cookie, personId } = await staffSession();
    const sourceJobId = await seedSourceJob(cookie, personId);
    // Strip the source's assignments entirely (the ownerless-source shape).
    await t.db.delete(jobStaffAssignments).where(eq(jobStaffAssignments.jobId, sourceJobId));

    const { cookie: otherCookie, personId: otherPersonId } = await staffSession();
    const result = (await runAction(otherCookie, {
      _action: "duplicate-job",
      sourceJobId,
    })) as Response;
    const newJobId = jobIdFrom(result.headers.get("location") ?? "");
    const people = await getJobPeople(getDb(), { organizationId }, newJobId);
    expect(people.owners.map((owner) => owner.personId)).toEqual([otherPersonId]);
  });

  it("duplicates legacy jobs with prohibited criteria but leaves the brief blank", async () => {
    const { cookie, personId } = await staffSession();
    const sourceJobId = await seedSourceJob(cookie, personId);
    // A pre-gate row: seeded PAST the choke on purpose — the lint would
    // refuse this text today, which is exactly the degradation under test.
    await t.db.insert(jobBriefs).values({
      organizationId,
      jobId: sourceJobId,
      meetCriteria: "Handled monthly closing independently",
      declineCriteria: "35歳以下は見送る",
    });

    const result = (await runAction(cookie, {
      _action: "duplicate-job",
      sourceJobId,
    })) as Response;
    expect(result.status).toBe(302);
    const newJobId = jobIdFrom(result.headers.get("location") ?? "");

    // The duplicate lands: posting and people are copied…
    const record = await getJobPosting(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      newJobId,
    );
    expect(record?.posting.title).toBe("Copy of Accounting staff");
    const people = await getJobPeople(getDb(), { organizationId }, newJobId);
    expect(people.owners.map((owner) => owner.personId)).toEqual([personId]);
    // …but the brief copy was refused by the save-time lint and skipped.
    expect(await getJobBriefRecord(getDb(), { organizationId }, newJobId)).toBeNull();
  });

  it("rejects foreign or missing sourceJobId with 400 without duplication", async () => {
    const { cookie } = await staffSession();
    const strangerOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Another Company" }).returning(),
    ).id;
    const strangerJobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: strangerOrganizationId,
          title: "External job",
          posting: PUBLISHABLE_DRAFT,
        })
        .returning(),
    ).id;

    const before = (await t.db.select().from(jobs)).length;
    const result = await runAction(cookie, {
      _action: "duplicate-job",
      sourceJobId: strangerJobId,
    });
    expect((result as { init?: { status?: number } }).init?.status).toBe(400);
    const malformed = await runAction(cookie, {
      _action: "duplicate-job",
      sourceJobId: "not-a-uuid",
    });
    expect((malformed as { init?: { status?: number } }).init?.status).toBe(400);
    expect((await t.db.select().from(jobs)).length).toBe(before);
  });
});

describe("/jobs/new create × the occupation row check", () => {
  it("rejects unknown occupation ids with 400 without inserting jobs", async () => {
    const { cookie } = await staffSession();
    const result = await runAction(cookie, {
      intent: "create",
      posting: JSON.stringify({
        ...MINIMAL_DRAFT,
        occupations: [{ id: "00000000-0000-4000-8000-00000000c0de", name: "Ghost" }],
      }),
      people: JSON.stringify({ owners: [], interviewers: [] }),
    });
    expect(dataStatusOf(result)).toBe(400);
    expect(await t.db.select().from(jobs)).toHaveLength(0);
  });
});
