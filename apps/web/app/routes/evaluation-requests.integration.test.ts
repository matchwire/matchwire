import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  evaluationRequests,
  getDb,
  jobs,
  organizations,
  persons,
  requestEvaluation,
  saveJobPeople,
  setJobAssigneeOnly,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  surfaceForTest,
} from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./evaluation-requests";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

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

/** Invite + accept + sign in one staff member; returns cookie + personId. */
async function staffSession(
  role: "member" | "evaluator" = "member",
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
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

/** One open request from the staff member to `evaluatorId` (themselves unless named), over one seeded candidate. */
async function seedRequest(staffId: string, evaluatorId: string = staffId): Promise<string> {
  const candidate = first(
    await t.db
      .insert(persons)
      .values({
        name: "Candidate",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Candidate" } },
      })
      .returning(),
  );
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE Lead",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE Lead",
          description: "Reliability design.",
          hiringOrganization: { name: "Hiring Company" },
        },
      })
      .returning(),
  );
  // The organization met the candidate on the request's job.
  await surfaceForTest(t.db, { organizationId, personId: candidate.id, jobId: job.id });
  const { request } = await requestEvaluation(
    getDb(),
    { organizationId },
    { personId: null },
    {
      jobId: job.id,
      requesterPersonId: staffId,
      evaluatorPersonId: evaluatorId,
      personIds: [candidate.id],
    },
  );
  return request.id;
}

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/evaluation-requests", {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({
      request,
      context,
      params: {},
    } as unknown as Parameters<typeof action>[0]);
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

const requestRow = async (requestId: string) =>
  first(await t.db.select().from(evaluationRequests).where(eq(evaluationRequests.id, requestId)));

describe("treats inaccessible evaluation requests as missing on cancellation", () => {
  it("returns the same 400 and body for unauthorized staff and unknown ids", async () => {
    const requester = await staffSession();
    const requestId = await seedRequest(requester.personId);
    const outside = await staffSession();

    const absent = await runAction(outside.cookie, {
      _action: "cancel",
      requestId: randomUUID(),
      _panel: "1",
    });
    const answer = await runAction(outside.cookie, { _action: "cancel", requestId, _panel: "1" });
    expect(statusOf(answer)).toBe(400);
    expect(statusOf(absent)).toBe(400);
    expect(dataOf(answer)).toEqual(dataOf(absent));
  });
});

describe("evaluation request cancellation with the fetcher marker", () => {
  it("AC2: cancels in storage and returns JSON success for panels while preserving unmarked 302 responses", async () => {
    const { cookie, personId } = await staffSession();
    const marked = await seedRequest(personId);
    const result = await runAction(cookie, { _action: "cancel", requestId: marked, _panel: "1" });
    expect(result).toEqual({ ok: true });
    expect((await requestRow(marked)).canceledAt).not.toBeNull();

    // The marker-less leg keeps the byte-identical redirect — its page
    // loss (first-page landing) included.
    const bare = await seedRequest(personId);
    const thrown = await thrownBy(() => runAction(cookie, { _action: "cancel", requestId: bare }));
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe(
      "/evaluation-requests?tab=sent&canceled=1",
    );
    expect((await requestRow(bare)).canceledAt).not.toBeNull();
  });

  it("AC2: returns identical typed errors such as already_canceled on both paths", async () => {
    const { cookie, personId } = await staffSession();
    const requestId = await seedRequest(personId);
    await runAction(cookie, { _action: "cancel", requestId, _panel: "1" });

    const bare = await runAction(cookie, { _action: "cancel", requestId });
    const marked = await runAction(cookie, { _action: "cancel", requestId, _panel: "1" });
    expect(statusOf(bare)).toBe(400);
    expect(statusOf(marked)).toBe(400);
    expect(dataOf(marked)).toEqual(dataOf(bare));

    // A tampered (non-UUID) id stays the same typed 400 on both legs too.
    const bareBad = await runAction(cookie, { _action: "cancel", requestId: "not-a-uuid" });
    const markedBad = await runAction(cookie, {
      _action: "cancel",
      requestId: "not-a-uuid",
      _panel: "1",
    });
    expect(statusOf(bareBad)).toBe(400);
    expect(statusOf(markedBad)).toBe(400);
    expect(dataOf(markedBad)).toEqual(dataOf(bareBad));
  });
});

async function runLoader(cookie: string, search: string) {
  const request = new Request(`http://localhost/evaluation-requests${search}`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: Awaited<ReturnType<typeof loader>> | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({
      request,
      context,
      params: {},
    } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader did not run");
  return result;
}

/** `count` requests from (and to) the staff member, one minute apart; ids newest first — the list's order. */
async function seedRequests(staffId: string, count: number): Promise<string[]> {
  const first = await seedRequest(staffId);
  const source = await requestRow(first);
  const base = Date.now() - 86_400_000;
  const rows = await t.db
    .insert(evaluationRequests)
    .values(
      Array.from({ length: count - 1 }, (_, index) => ({
        organizationId,
        jobId: source.jobId,
        requesterPersonId: staffId,
        evaluatorPersonId: staffId,
        createdAt: new Date(base - index * 60_000),
      })),
    )
    .returning();
  return [
    first,
    ...[...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map((row) => row.id),
  ];
}

describe("/evaluation-requests loader — the numbered pager", () => {
  it("?tab=sent&page=2 reads from the 21st row and returns page, total and pageSize", async () => {
    const { cookie, personId } = await staffSession();
    const ids = await seedRequests(personId, 23);
    const second = await runLoader(cookie, "?tab=sent&page=2");
    expect(second.entries.map((entry) => entry.id)).toEqual(ids.slice(20));
    expect(second).toMatchObject({ page: 2, total: 23, pageSize: 20, tab: "sent" });
    expect(second).not.toHaveProperty("nextCursor");

    const received = await runLoader(cookie, "");
    expect(received.entries.map((entry) => entry.id)).toEqual(ids.slice(0, 20));
    expect(received).toMatchObject({ page: 1, total: 23, tab: "received" });
  });

  it("a page that is not a number or below 1 is the first page; past the end is the last; an old ?cursor= is not read", async () => {
    const { cookie, personId } = await staffSession();
    const ids = await seedRequests(personId, 23);
    for (const search of ["?tab=sent&page=abc", "?tab=sent&page=0", "?tab=sent&cursor=bogus"]) {
      const result = await runLoader(cookie, search);
      expect(result.page).toBe(1);
      expect(result.entries.map((entry) => entry.id)).toEqual(ids.slice(0, 20));
    }
    const past = await runLoader(cookie, "?tab=sent&page=99");
    expect(past.page).toBe(2);
    expect(past.entries.map((entry) => entry.id)).toEqual(ids.slice(20));
  });

  it("a canceled request stays in the list and in the total; the notice params ride the loader as before", async () => {
    const { cookie, personId } = await staffSession();
    const ids = await seedRequests(personId, 21);
    await runAction(cookie, { _action: "cancel", requestId: ids[20] ?? "", _panel: "1" });
    const result = await runLoader(cookie, "?tab=sent&page=2&canceled=1");
    expect(result).toMatchObject({ page: 2, total: 21, canceled: true, requested: false });
    expect(result.entries.map((entry) => [entry.id, entry.status])).toEqual([
      [ids[20], "canceled"],
    ]);
  });

  it("no request at all is page 1 of an empty list", async () => {
    const { cookie } = await staffSession();
    expect(await runLoader(cookie, "?page=3")).toMatchObject({ entries: [], page: 1, total: 0 });
  });
});

describe("job titles for received evaluation requests", () => {
  it("shows restricted job titles to requested evaluators without job assignments", async () => {
    const requester = await staffSession();
    const evaluator = await staffSession("evaluator");
    const requestId = await seedRequest(requester.personId, evaluator.personId);
    const { jobId } = await requestRow(requestId);
    if (jobId === null) throw new Error("the seeded request names a job");
    await saveJobPeople(
      getDb(),
      { organizationId },
      { jobId, actorPersonId: null, people: { owners: [requester.personId], interviewers: [] } },
    );
    await setJobAssigneeOnly(
      getDb(),
      { organizationId },
      { jobId, actorPersonId: requester.personId, assigneeOnly: true },
    );
    const received = await runLoader(evaluator.cookie, "");
    expect(received.entries.map((entry) => [entry.id, entry.jobTitle])).toEqual([
      [requestId, "SRE Lead"],
    ]);
  });
});
