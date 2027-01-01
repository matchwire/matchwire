import { randomUUID } from "node:crypto";
import {
  closeDb,
  confirmInterviewSlot,
  openThread,
  proposeInterviewSlot,
  createStaffInvitation,
  employerAskResponses,
  getDb,
  jobs,
  MATCH_ROUND_SURFACE,
  organizations,
  persons,
  recordShownImpressions,
  saveCompanyProfile,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  COMPANY_PROFILE_VERSION,
  OPEN_THREAD_INPUT_VERSION,
  type OrgMemberRole,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./report";

/**
 * With a real database (ADR-0056), the report loader requires full staff,
 * normalizes job and window filters, derives the initial company-to-job path,
 * and uses one window for every movement read. The response action rejects
 * unknown or incoherent inputs without writes, maps invisible jobs to the same
 * refusal, and persists valid responses with their expected follow-up. The
 * `have` response redirects only to a catalog-derived input route, while a
 * draft opens the corresponding chat only while it is still available.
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

async function staffSession(
  role: OrgMemberRole = "member",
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
  return {
    cookie: cookieOf(signedIn.headers),
    personId: first(
      await t.db.select({ id: persons.id }).from(persons).where(eq(persons.email, email)),
    ).id,
  };
}

async function seedPublishedJob(title: string): Promise<{ id: string }> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "A job.",
          hiringOrganization: { name: "Hiring Company" },
        },
        publishedAt: new Date("2026-05-18T00:00:00Z"),
      })
      .returning(),
  );
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie: string | undefined, search = ""): Promise<LoaderData> {
  const request = new Request(`http://localhost/report${search}`, {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = (await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0])) as LoaderData;
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

const statusOf = async (run: Promise<unknown>): Promise<number | undefined> => {
  try {
    await run;
    return undefined;
  } catch (thrown) {
    return (
      (thrown as { init?: { status?: number }; status?: number }).init?.status ??
      (thrown as { status?: number }).status
    );
  }
};

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/report", {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, params: {}, context } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

const dataStatusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const askRespond = (jobId: string, rest: Record<string, string>) => ({
  _action: "ask-respond",
  jobId,
  ...rest,
});

describe("/report loader", () => {
  it("directs to /company without aggregates when company details and published jobs are absent", async () => {
    const { cookie } = await staffSession();
    const data = await runLoader(cookie);
    expect(data.options).toEqual([]);
    expect(data.dayOne).toEqual({ href: "/company" });
    expect(data.market).toBeNull();
    expect(data.flow).toBeNull();
  });

  it("directs to /jobs/new with company details but no published jobs", async () => {
    const { cookie } = await staffSession();
    await saveCompanyProfile(
      getDb(),
      { organizationId },
      {
        profile: { schemaVersion: COMPANY_PROFILE_VERSION, intro: "An engineering company." },
      },
    );
    const data = await runLoader(cookie);
    expect(data.options).toEqual([]);
    expect(data.dayOne).toEqual({ href: "/jobs/new" });
  });

  it("selects all jobs for invalid or empty job queries and keeps only valid IDs in mixed queries", async () => {
    const { cookie } = await staffSession();
    const jobA = await seedPublishedJob("SRE");
    const jobB = await seedPublishedJob("Backend");
    const all = await runLoader(cookie, "?job=garbage");
    expect(new Set(all.selectedJobIds)).toEqual(new Set([jobA.id, jobB.id]));
    const one = await runLoader(cookie, `?job=${jobA.id},${randomUUID()}`);
    expect(one.selectedJobIds).toEqual([jobA.id]);
    const empty = await runLoader(cookie, "?job=");
    expect(new Set(empty.selectedJobIds)).toEqual(new Set([jobA.id, jobB.id]));
  });

  it("accepts m1, m3 or m6 for w, defaults to m1 and returns all aggregates", async () => {
    const { cookie } = await staffSession();
    await seedPublishedJob("SRE");
    const m3 = await runLoader(cookie, "?w=m3");
    expect(m3.window).toBe("m3");
    expect(m3.flow?.window).toBe("m3");
    expect(m3.trend?.granularity).toBe("fortnight");
    const fallback = await runLoader(cookie, "?w=all");
    expect(fallback.window).toBe("m1");
    // Market snapshot is independent of the movement window.
    const m1 = await runLoader(cookie, "?w=m1");
    expect(m1.market).toEqual(m3.market);
  });

  it("returns the matched candidates of the selected jobs as the considered stage and the trend", async () => {
    const { cookie } = await staffSession();
    const matched = await seedPublishedJob("SRE");
    const unmatched = await seedPublishedJob("Backend");
    await recordShownImpressions(getDb(), null, {
      viewerToken: randomUUID(),
      itemKind: "job",
      surface: MATCH_ROUND_SURFACE,
      rankerVersion: "test-ranker",
      refs: [matched.id],
    });
    const both = await runLoader(cookie);
    expect(both.flow?.total.stages[0]).toMatchObject({ measurable: true, count: 1 });
    expect(both.trend?.points.map((point) => point.count)).toEqual([1]);
    const none = await runLoader(cookie, `?job=${unmatched.id}`);
    expect(none.flow?.total.stages[0]).toMatchObject({ measurable: false, count: null });
    expect(none.trend).toEqual({ granularity: "week", measurable: false, points: [] });
  });

  it("rejects evaluators with fullStaffOnly 403 and redirects guests to sign-in", async () => {
    const { cookie } = await staffSession("evaluator");
    expect(await statusOf(runLoader(cookie))).toBe(403);
    expect(await statusOf(runLoader(undefined))).toBe(302);
  });
});

describe("/report action — ask-respond", () => {
  it("returns 400 without writes for unknown intents, rules, responses or mismatched kinds", async () => {
    const job = await seedPublishedJob("SRE");
    const { cookie } = await staffSession();
    const cases: Record<string, string>[] = [
      { _action: "publish", jobId: job.id, rule: "tell_unwritten", response: "have" },
      askRespond(job.id, { rule: "unknown_rule", response: "have" }),
      askRespond(job.id, { rule: "tell_unwritten", response: "maybe" }),
      // Reject response kinds that do not match fact and rework rules.
      askRespond(job.id, { rule: "tell_unwritten", response: "viewed" }),
      askRespond(job.id, { rule: "agent_draft", response: "have" }),
    ];
    for (const fields of cases) {
      expect(dataStatusOf(await runAction(cookie, fields))).toBe(400);
    }
    await expect(t.db.select().from(employerAskResponses)).resolves.toHaveLength(0);
  });

  it("returns the same job_not_found 400 without writing for invisible job IDs", async () => {
    const { cookie } = await staffSession();
    for (const jobId of ["not-a-uuid", "00000000-0000-4000-8000-000000000000"]) {
      expect(
        dataStatusOf(
          await runAction(cookie, askRespond(jobId, { rule: "tell_unwritten", response: "none" })),
        ),
      ).toBe(400);
    }
    await expect(t.db.select().from(employerAskResponses)).resolves.toHaveLength(0);
  });

  it("saves none or later in one latest-wins row and stays on the page", async () => {
    const job = await seedPublishedJob("SRE");
    const { cookie } = await staffSession();
    await expect(
      runAction(cookie, askRespond(job.id, { rule: "tell_unwritten", response: "none" })),
    ).resolves.toEqual({ ok: true, intent: "ask-respond", response: "none" });
    await expect(
      runAction(cookie, askRespond(job.id, { rule: "tell_unwritten", response: "later" })),
    ).resolves.toEqual({ ok: true, intent: "ask-respond", response: "later" });
    const rows = await t.db.select().from(employerAskResponses);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      jobId: job.id,
      rule: "tell_unwritten",
      refKey: "",
      response: "later",
    });
  });

  it("saves affirmative responses and redirects to the catalog destination for tell or job scheduling", async () => {
    const job = await seedPublishedJob("SRE");
    const { cookie } = await staffSession();
    const toTell = await runAction(
      cookie,
      askRespond(job.id, { rule: "tell_unwritten", response: "have" }),
    );
    expect(toTell).toBeInstanceOf(Response);
    expect((toTell as Response).status).toBe(302);
    expect((toTell as Response).headers.get("location")).toBe(`/jobs/${job.id}/tell`);
    const toPipeline = await runAction(
      cookie,
      askRespond(job.id, { rule: "interview_rate_slots", response: "have" }),
    );
    expect((toPipeline as Response).headers.get("location")).toBe(`/jobs/${job.id}`);
    const rows = await t.db.select().from(employerAskResponses);
    expect(rows.map((row) => [row.rule, row.response]).sort()).toEqual([
      ["interview_rate_slots", "have"],
      ["tell_unwritten", "have"],
    ]);
  });

  it("saves viewed for decline_pattern_tell and redirects to tell with ?draft=1", async () => {
    const job = await seedPublishedJob("SRE");
    const { cookie } = await staffSession();
    // JSON-array encoded (no raw newline): the multipart round-trip must
    // return the key byte-identical, or viewed suppression never matches.
    const refKey = JSON.stringify(["Can you join the on-call rotation?", "Seems difficult"]);
    const result = await runAction(
      cookie,
      askRespond(job.id, { rule: "decline_pattern_tell", refKey, response: "viewed" }),
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("location")).toBe(`/jobs/${job.id}/tell?draft=1`);
    const rows = await t.db.select().from(employerAskResponses);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rule: "decline_pattern_tell", refKey, response: "viewed" });
  });

  it("rejects an invented draft without saving or redirecting", async () => {
    const { cookie } = await staffSession("admin");
    const job = await seedPublishedJob("Engineering");
    expect(
      dataStatusOf(
        await runAction(
          cookie,
          askRespond(job.id, { rule: "agent_draft", refKey: "draft:1", response: "viewed" }),
        ),
      ),
    ).toBe(400);
    expect(await t.db.select().from(employerAskResponses)).toEqual([]);
  });

  it("opens the first confirmation draft for its author and suppresses only that invitation", async () => {
    const { cookie, personId } = await staffSession("admin");
    const { id: jobId } = await seedPublishedJob("Engineering");
    const other = await seedPublishedJob("Design");
    async function confirm(name: string) {
      const candidate = first(
        await t.db
          .insert(persons)
          .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
          .returning(),
      );
      const thread = await openThread(t.db, {
        organizationId,
        schemaVersion: OPEN_THREAD_INPUT_VERSION,
        subject: { kind: "job", ref: jobId },
        participants: [
          { personId, role: "employer" },
          { personId: candidate.id, role: "candidate" },
        ],
      });
      const { candidacy } = await openCandidacyForTest(t.db, { jobId, personId: candidate.id });
      const slot = await proposeInterviewSlot(
        t.db,
        { organizationId },
        { candidacyId: candidacy.id, startsAt: futureSlotStart(5) },
      );
      const { confirmedAt } = await confirmInterviewSlot(
        t.db,
        { organizationId },
        { slotId: slot.id, actorPersonId: personId },
      );
      return { threadId: thread.id, confirmedAt };
    }
    const a = await confirm("Ada");
    const b = await confirm("Kai");
    const drafts = async (search = "") =>
      (await runLoader(cookie, search)).asks?.items.filter(
        (entry) => entry.rule === "agent_draft",
      ) ?? [];
    expect(await drafts(`?job=${other.id}`)).toEqual([]);
    const offered = await drafts(`?job=${jobId}`);
    expect(offered).toHaveLength(2);
    const entry = first(
      offered.filter((item) => item.input.kind === "thread" && item.input.threadId === a.threadId),
    );
    expect(entry).toEqual({
      jobId,
      rule: "agent_draft",
      kind: "rework",
      refKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      source: { type: "event", kind: "interview_confirmed", occurredAt: a.confirmedAt },
      input: { kind: "thread", threadId: a.threadId },
    });
    const fields = askRespond(jobId, {
      rule: entry.rule,
      refKey: entry.refKey,
      response: "viewed",
      threadId: b.threadId,
    });
    const result = await runAction(cookie, fields);
    expect((result as Response).headers.get("location")).toBe(
      `/messages/${a.threadId}#reply-draft`,
    );
    expect(await drafts()).toMatchObject([{ input: { threadId: b.threadId } }]);
    expect(dataStatusOf(await runAction(cookie, fields))).toBe(400);
  });
});
