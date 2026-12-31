import { randomUUID } from "node:crypto";
import {
  closeDb,
  createOrgImportSources,
  createStaffInvitation,
  getDb,
  getJobBriefRecord,
  jobBriefs,
  jobBriefVersions,
  jobs,
  listOrgImportSources,
  markOrgImportSourceDrafted,
  markOrgImportSourceFailed,
  markOrgImportSourceProcessing,
  organizationImportSources,
  organizations,
  persons,
  saveJobBrief,
  transitionRequisition,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  JOB_POSTING_VERSION,
  type JobPosting,
  jobImportFragmentSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./job-brief";
import { action as tellAction, loader as tellLoader } from "./job-tell";

/**
 * With a real database (ADR-0056), imports register against their job. The
 * four-quadrant review stands from worker drafts; posting material persists
 * only through the human save action, while brief material and open
 * questions apply server-side through the `saveJobBrief` choke — refusals
 * write nothing.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let otherOrganizationId: string;
let jobId: string;
let inviterId: string;

const posting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Hiring Company" },
} as JobPosting;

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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "Another Company" }).returning(),
  ).id;
  jobId = first(
    await t.db
      .insert(jobs)
      .values({ organizationId: organizationId, title: posting.title, posting })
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

async function staffSession(): Promise<{ cookie: string }> {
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
  return { cookie: cookieOf(signedIn.headers) };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie: string): Promise<LoaderData> {
  const request = new Request(`http://localhost/jobs/${jobId}/brief`, { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: { jobId } } as never, async () => {
    result = (await loader({ request, context, params: { jobId } } as unknown as Parameters<
      typeof loader
    >[0])) as LoaderData;
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runForm(
  cookie: string,
  form: FormData,
  targetJobId = jobId,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const request = new Request(`http://localhost/jobs/${targetJobId}/brief`, {
    method: "POST",
    body: form,
    headers: { cookie, ...headers },
  });
  const context = new RouterContextProvider();
  const params = { jobId: targetJobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, context, params } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

type TellLoaderData = Awaited<ReturnType<typeof tellLoader>>;

/** The job's tell page (`/jobs/:jobId/tell`): its loader, or its action with `fields` (in English). */
async function runTell(cookie: string, fields?: Record<string, string>): Promise<unknown> {
  let body: FormData | undefined;
  if (fields !== undefined) {
    body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
  }
  const request = new Request(`http://localhost/jobs/${jobId}/tell`, {
    headers: { cookie, "accept-language": "en" },
    ...(body === undefined ? {} : { method: "POST", body }),
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    const args = { request, context, params } as never;
    result = fields === undefined ? await tellLoader(args) : await tellAction(args);
    return new Response(null);
  });
  return result;
}

const context = () => ({ organizationId });

async function storedPosting(): Promise<unknown> {
  const [row] = await t.db.select().from(jobs).where(eq(jobs.id, jobId));
  return row?.posting;
}

async function registerUrl(cookie: string, url: string): Promise<unknown> {
  const form = new FormData();
  form.set("_action", "register-imports");
  form.append("url", url);
  return await runForm(cookie, form);
}

const jobFragment = jobImportFragmentSchema.parse({
  description: "### Business and product\nWe simplify month-end closing.",
  skillsRequired: ["Experience closing monthly accounts independently"],
  skillsPreferred: ["SaaS administration experience"],
  meetCriteria: "Always meet applicants who handled monthly closing independently",
  openQuestions: ["How often can I work remotely?"],
});

async function registerAndDraft(cookie: string) {
  await registerUrl(cookie, "https://example.com/jd");
  const [row] = await listOrgImportSources(getDb(), context(), { jobId });
  if (row === undefined) throw new Error("fixture");
  await markOrgImportSourceProcessing(getDb(), context(), row.id);
  await markOrgImportSourceDrafted(getDb(), context(), row.id, {
    fragment: jobFragment,
    resolved: {},
  });
  return row;
}

function applyForm(sourceId: string, entryKey: string): FormData {
  const form = new FormData();
  form.set("_action", "apply-brief-import");
  form.set("sourceId", sourceId);
  form.set("entryKey", entryKey);
  return form;
}

describe("job-face registration and the four-quadrant review", () => {
  it("registers under this job's face and stands the review after the worker", async () => {
    const { cookie } = await staffSession();
    expect(await registerUrl(cookie, "https://example.com/jd")).toMatchObject({
      ok: true,
      registered: 1,
    });

    const rows = await listOrgImportSources(getDb(), context(), { jobId });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.jobId).toBe(jobId);
    // The company face sees nothing (face disjointness at the route seam).
    expect(await listOrgImportSources(getDb(), context(), { jobId: null })).toHaveLength(0);

    const pendingView = await runLoader(cookie);
    expect(pendingView.importTray.hasPending).toBe(true);
    expect(pendingView.importTray.review.summary).toEqual({
      publicFacts: 0,
      briefMaterials: 0,
      openQuestions: 0,
      conflicts: 0,
    });

    const row = rows[0] as NonNullable<(typeof rows)[0]>;
    await markOrgImportSourceProcessing(getDb(), context(), row.id);
    await markOrgImportSourceDrafted(getDb(), context(), row.id, {
      fragment: jobFragment,
      resolved: {},
    });

    const view = await runLoader(cookie);
    const review = view.importTray.review;
    // Empty lanes stand as public facts; the non-empty stored description
    // stands as a conflict; brief material and the question take their rooms.
    expect(review.publicFacts.map((entry) => entry.entryKey)).toEqual([
      "skills:required",
      "skills:preferred",
    ]);
    expect(review.conflicts).toMatchObject([
      {
        entryKey: "description",
        currentValue: "Monthly close",
        draftValue: jobFragment.description,
      },
    ]);
    expect(review.briefMaterials).toMatchObject([{ entryKey: "brief:meetCriteria", mode: "fill" }]);
    expect(review.openQuestions).toMatchObject([{ text: "How often can I work remotely?" }]);
    // Import stands a review only; it never confirms or mutates the posting automatically.
    expect(await storedPosting()).toEqual(posting);
  });

  it("resolve-import-entries consumes the ledger without touching the posting", async () => {
    const { cookie } = await staffSession();
    const row = await registerAndDraft(cookie);

    const resolve = new FormData();
    resolve.set("_action", "resolve-import-entries");
    resolve.set("sourceId", row.id);
    resolve.set("entryKey", "description");
    resolve.set("resolution", "applied");
    expect(await runForm(cookie, resolve)).toMatchObject({ ok: true });

    const dismiss = new FormData();
    dismiss.set("_action", "resolve-import-entries");
    dismiss.set("sourceId", row.id);
    dismiss.set("entryKey", "skills:required");
    dismiss.set("resolution", "dismissed");
    expect(await runForm(cookie, dismiss)).toMatchObject({ ok: true });

    const view = await runLoader(cookie);
    // Consumed entries never re-appear; the untouched lane still stands.
    expect(view.importTray.review.conflicts).toEqual([]);
    expect(view.importTray.review.publicFacts.map((entry) => entry.entryKey)).toEqual([
      "skills:preferred",
    ]);
    expect(view.importTray.sources[0]?.resolvedCount).toBe(2);
    // Advancing the tray ledger does not bypass the posting save action.
    expect(await storedPosting()).toEqual(posting);
  });

  it("refuses forged resolve payloads and guarded URLs", async () => {
    const { cookie } = await staffSession();
    const bad = new FormData();
    bad.set("_action", "resolve-import-entries");
    bad.set("sourceId", "not-a-uuid");
    bad.set("entryKey", "description");
    bad.set("resolution", "applied");
    expect(statusOf(await runForm(cookie, bad))).toBe(400);

    expect(statusOf(await registerUrl(cookie, "http://169.254.169.254/latest"))).toBe(400);
    expect(await listOrgImportSources(getDb(), context(), { jobId })).toHaveLength(0);
  });

  it("apply-brief-import fills an empty brief field from the stored draft and consumes the entry", async () => {
    const { cookie } = await staffSession();
    const row = await registerAndDraft(cookie);

    expect(await runForm(cookie, applyForm(row.id, "brief:meetCriteria"))).toMatchObject({
      ok: true,
    });

    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.version).toBe(1);
    expect(record?.brief.meetCriteria).toBe(
      "Always meet applicants who handled monthly closing independently",
    );
    const view = await runLoader(cookie);
    expect(view.importTray.review.briefMaterials).toEqual([]);
    expect(view.importTray.sources[0]?.resolvedCount).toBe(1);
    expect(await storedPosting()).toEqual(posting);
  });

  it("apply-brief-import appends to a filled field with a blank-line separator, advancing the version", async () => {
    const { cookie } = await staffSession();
    const row = await registerAndDraft(cookie);
    await saveJobBrief(getDb(), context(), {
      jobId,
      brief: {
        meetCriteria: "Existing criteria",
        declineCriteria: null,
        salaryLatitude: null,
        talkingPoints: null,
      },
    });

    expect(await runForm(cookie, applyForm(row.id, "brief:meetCriteria"))).toMatchObject({
      ok: true,
    });

    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.version).toBe(2);
    expect(record?.brief.meetCriteria).toBe(
      "Existing criteria\n\nAlways meet applicants who handled monthly closing independently",
    );
  });

  it("apply-brief-import lands an open question on meetCriteria with the interview prefix", async () => {
    const { cookie } = await staffSession();
    const row = await registerAndDraft(cookie);

    expect(
      await runForm(cookie, applyForm(row.id, "question:how often can i work remotely?")),
    ).toMatchObject({
      ok: true,
    });

    const record = await getJobBriefRecord(getDb(), context(), jobId);
    // The middleware resolves the default locale (en) without a cookie.
    expect(record?.brief.meetCriteria).toBe(
      "Confirm in the interview: How often can I work remotely?",
    );
    const view = await runLoader(cookie);
    expect(view.importTray.review.openQuestions).toEqual([]);
  });

  it("apply-brief-import refuses forged keys and invisible jobs with zero writes", async () => {
    const { cookie } = await staffSession();
    const row = await registerAndDraft(cookie);

    // salaryLatitude never stood in this draft — a forged key applies nothing.
    expect(statusOf(await runForm(cookie, applyForm(row.id, "brief:salaryLatitude")))).toBe(400);
    expect(await getJobBriefRecord(getDb(), context(), jobId)).toBeNull();

    const strangerJobId = first(
      await t.db
        .insert(jobs)
        .values({ organizationId: otherOrganizationId, title: "External job", posting })
        .returning(),
    ).id;
    expect(
      statusOf(await runForm(cookie, applyForm(row.id, "brief:meetCriteria"), strangerJobId)),
    ).toBe(400);
    expect(await getJobBriefRecord(getDb(), context(), jobId)).toBeNull();
    const view = await runLoader(cookie);
    expect(view.importTray.sources[0]?.resolvedCount).toBe(0);
  });

  it("apply-brief-import returns 409 on a closed seat and writes nothing", async () => {
    const { cookie } = await staffSession();
    const row = await registerAndDraft(cookie);
    await transitionRequisition(
      getDb(),
      context(),
      { side: "staff", personId: null },
      { jobId, to: "closed" },
    );

    expect(statusOf(await runForm(cookie, applyForm(row.id, "brief:meetCriteria")))).toBe(409);
    expect(await getJobBriefRecord(getDb(), context(), jobId)).toBeNull();
    const view = await runLoader(cookie);
    expect(view.importTray.sources[0]?.resolvedCount).toBe(0);
  });

  it("flags prohibited import criteria in preview and rejects application with 400 without writes or consuming the entry", async () => {
    const { cookie } = await staffSession();
    await registerUrl(cookie, "https://example.com/jd");
    const [row] = await listOrgImportSources(getDb(), context(), { jobId });
    if (row === undefined) throw new Error("fixture");
    await markOrgImportSourceProcessing(getDb(), context(), row.id);
    await markOrgImportSourceDrafted(getDb(), context(), row.id, {
      fragment: jobImportFragmentSchema.parse({ declineCriteria: "35歳以下は見送る" }),
      resolved: {},
    });

    // The pure fold annotates the candidate for the preview (apply disabled
    // client-side; enforcement stays the choke below).
    const before = await runLoader(cookie);
    expect(before.importTray.review.briefMaterials).toMatchObject([
      {
        entryKey: "brief:declineCriteria",
        prohibited: [{ entryId: "age-limit-ja", expression: "35歳以下" }],
      },
    ]);

    // A forced apply POST hits the same save-time gate: 400 with the SAME
    // stable refusal as the tell save (in English).
    const result = await runForm(cookie, applyForm(row.id, "brief:declineCriteria"), jobId, {
      "accept-language": "en",
    });
    expect(statusOf(result)).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "This cannot be saved because it contains criteria that must not be used: decline criteria: “35歳以下”. Rephrase in terms of the applicant's own aptitude, ability, experience, and working conditions.",
    );

    // Zero writes, and the entry is NOT consumed — it stays in the tray for
    // the human to exclude deliberately.
    expect(await getJobBriefRecord(getDb(), context(), jobId)).toBeNull();
    const after = await runLoader(cookie);
    expect(after.importTray.sources[0]?.resolvedCount).toBe(0);
    expect(after.importTray.review.briefMaterials).toHaveLength(1);
  });

  it("rejects a clean suggestion combined with prohibited existing values at the same boundary", async () => {
    const { cookie } = await staffSession();
    const row = await registerAndDraft(cookie);
    // A pre-gate stored row seeded PAST the choke: the merge (current +
    // candidate) is what the choke lints, so even a clean candidate refuses.
    await t.db.insert(jobBriefs).values({
      organizationId,
      jobId,
      meetCriteria: "外国籍の方は見送る",
    });

    // The clean candidate itself carries no preview annotation…
    const before = await runLoader(cookie);
    expect(before.importTray.review.briefMaterials[0]).toMatchObject({
      entryKey: "brief:meetCriteria",
      mode: "append",
    });
    expect(before.importTray.review.briefMaterials[0]).not.toHaveProperty("prohibited");

    // …but the merged document refuses, quoting the CURRENT value's text.
    const result = await runForm(cookie, applyForm(row.id, "brief:meetCriteria"), jobId, {
      "accept-language": "en",
    });
    expect(statusOf(result)).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toContain("meeting bar: “国籍”");

    // The stored pre-gate row is untouched and the entry is unconsumed.
    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.brief.meetCriteria).toBe("外国籍の方は見送る");
    expect(record?.version).toBe(1);
    const after = await runLoader(cookie);
    expect(after.importTray.sources[0]?.resolvedCount).toBe(0);
  });

  it("registers a pasted text queued with a first-line label; blank-only refuses the batch", async () => {
    const { cookie } = await staffSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append(
      "paste",
      "  \nWhy we need an accounting manager\nAble to close monthly accounts independently.\n",
    );
    expect(await runForm(cookie, form)).toMatchObject({ ok: true, registered: 1 });

    const rows = await listOrgImportSources(getDb(), context(), { jobId });
    expect(rows[0]?.kind).toBe("pasted_text");
    expect(rows[0]?.status).toBe("queued");
    expect(rows[0]?.ref).toBe("");
    expect(rows[0]?.label).toBe("Why we need an accounting manager");
    expect(rows[0]?.content).toBe(
      "Why we need an accounting manager\nAble to close monthly accounts independently.",
    );

    // A blank-only paste refuses the whole submission — the valid URL in the
    // same batch registers nothing (all-or-nothing).
    const mixed = new FormData();
    mixed.set("_action", "register-imports");
    mixed.append("url", "https://example.com/jd");
    mixed.append("paste", "   \n\t ");
    expect(statusOf(await runForm(cookie, mixed))).toBe(400);
    expect(await listOrgImportSources(getDb(), context(), { jobId })).toHaveLength(1);
  });
});

describe("an apply builds on the brief read under the job's row lock", () => {
  const MEET = "Always meet applicants who handled monthly closing independently";
  const DECLINE = "Decline candidates without practical accounting experience";
  const QUESTION = "Confirm in the interview: How often can I work remotely?";
  const MEET_KEY = "brief:meetCriteria";
  const DECLINE_KEY = "brief:declineCriteria";
  const QUESTION_KEY = "question:how often can i work remotely?";

  /** One drafted source carrying two brief fields and one open question. */
  async function draftBriefSource(cookie: string) {
    await registerUrl(cookie, "https://example.com/jd");
    const [row] = await listOrgImportSources(getDb(), context(), { jobId });
    if (row === undefined) throw new Error("fixture");
    await markOrgImportSourceProcessing(getDb(), context(), row.id);
    await markOrgImportSourceDrafted(getDb(), context(), row.id, {
      fragment: jobImportFragmentSchema.parse({
        meetCriteria: MEET,
        declineCriteria: DECLINE,
        openQuestions: ["How often can I work remotely?"],
      }),
      resolved: {},
    });
    return row;
  }
  async function lockWaiterCount(): Promise<number> {
    const result = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND wait_event IN ('transactionid', 'tuple')`,
    );
    return Number(result.rows[0]?.n ?? 0);
  }
  async function waitForLockWaiters(expected: number): Promise<void> {
    const deadline = Date.now() + 15_000;
    while ((await lockWaiterCount()) < expected) {
      if (Date.now() > deadline) throw new Error(`lock waiters never reached ${expected}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  type HolderTx = Parameters<Parameters<typeof t.db.transaction>[0]>[0];
  const jobRow = async (tx: HolderTx): Promise<void> => {
    await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, jobId)).for("update");
  };
  const sourceRow =
    (sourceId: string) =>
    async (tx: HolderTx): Promise<void> => {
      await tx
        .select({ id: organizationImportSources.id })
        .from(organizationImportSources)
        .where(eq(organizationImportSources.id, sourceId))
        .for("update");
    };
  /**
   * Run the saves in the given order behind a row another connection holds
   * (the job row unless stated): each is started once the one before it is
   * waiting on a lock. `beforeRelease` runs in the holder's transaction once
   * all are waiting. A wait that times out still releases the holder and
   * settles every started save, so a failing run reports its own assertion
   * rather than a held lock.
   */
  async function inOrder(
    saves: ReadonlyArray<() => Promise<unknown>>,
    hold: (tx: HolderTx) => Promise<void> = jobRow,
    beforeRelease: (tx: HolderTx) => Promise<void> = async () => {},
  ): Promise<unknown[]> {
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = (): void => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    let waiting = false;
    const holder = t.db.transaction(async (tx) => {
      await hold(tx);
      held();
      await released;
      if (waiting) await beforeRelease(tx);
    });
    await holding;
    const started: Array<Promise<unknown>> = [];
    let holderEnd: PromiseSettledResult<void> | undefined;
    try {
      for (const save of saves) {
        started.push(save());
        await waitForLockWaiters(started.length);
      }
      waiting = true;
    } finally {
      release();
      [holderEnd] = await Promise.allSettled([holder]);
      await Promise.allSettled(started);
    }
    if (holderEnd?.status === "rejected") throw holderEnd.reason;
    return await Promise.all(started);
  }
  const apply = (cookie: string, sourceId: string, entryKey: string) => () =>
    runForm(cookie, applyForm(sourceId, entryKey));
  async function resolved(): Promise<Record<string, string>> {
    const [row] = await listOrgImportSources(getDb(), context(), { jobId });
    return row?.draft?.resolved ?? {};
  }
  const snapshotCount = async (): Promise<number> =>
    (await t.db.select().from(jobBriefVersions).where(eq(jobBriefVersions.jobId, jobId))).length;

  it("two entries for two fields land in order — both answer ok, both texts are stored, both are consumed", async () => {
    const { cookie } = await staffSession();
    const row = await draftBriefSource(cookie);

    const [meet, second] = await inOrder([
      apply(cookie, row.id, MEET_KEY),
      apply(cookie, row.id, DECLINE_KEY),
    ]);

    expect(meet).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: true });
    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.brief.meetCriteria).toBe(MEET);
    expect(record?.brief.declineCriteria).toBe(DECLINE);
    expect(record?.version).toBe(2);
    expect(await resolved()).toEqual({ [MEET_KEY]: "applied", [DECLINE_KEY]: "applied" });
  });

  it("two entries for one field land in order — the field holds both, in arrival order, a blank line between", async () => {
    const { cookie } = await staffSession();
    const row = await draftBriefSource(cookie);

    const [material, question] = await inOrder([
      apply(cookie, row.id, MEET_KEY),
      apply(cookie, row.id, QUESTION_KEY),
    ]);

    expect(material).toMatchObject({ ok: true });
    expect(question).toMatchObject({ ok: true });
    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.brief.meetCriteria).toBe(`${MEET}\n\n${QUESTION}`);
    expect(await resolved()).toEqual({ [MEET_KEY]: "applied", [QUESTION_KEY]: "applied" });
  });

  it("a whole-document save of another field lands first, an apply second — both are stored", async () => {
    const { cookie } = await staffSession();
    const row = await draftBriefSource(cookie);

    const [, applied] = await inOrder([
      () =>
        saveJobBrief(getDb(), context(), {
          jobId,
          brief: {
            meetCriteria: null,
            declineCriteria: null,
            salaryLatitude: "Manual salary range",
            talkingPoints: null,
          },
        }),
      apply(cookie, row.id, MEET_KEY),
    ]);

    expect(applied).toMatchObject({ ok: true });
    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.brief.salaryLatitude).toBe("Manual salary range");
    expect(record?.brief.meetCriteria).toBe(MEET);
  });

  it("the same entry applied twice in order — both answer ok, the text is appended once, one version", async () => {
    const { cookie } = await staffSession();
    const row = await draftBriefSource(cookie);
    await saveJobBrief(getDb(), context(), {
      jobId,
      brief: {
        meetCriteria: "Existing criteria",
        declineCriteria: null,
        salaryLatitude: null,
        talkingPoints: null,
      },
    });

    const results = await inOrder([
      apply(cookie, row.id, MEET_KEY),
      apply(cookie, row.id, MEET_KEY),
    ]);

    for (const result of results) expect(result).toMatchObject({ ok: true });
    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.brief.meetCriteria).toBe(`Existing criteria\n\n${MEET}`);
    expect(record?.version).toBe(2);
    expect(await snapshotCount()).toBe(2);
  });

  it("the same entry applied twice while its source row is held — the first has saved but not consumed; the text is still appended once", async () => {
    const { cookie } = await staffSession();
    const row = await draftBriefSource(cookie);
    await saveJobBrief(getDb(), context(), {
      jobId,
      brief: {
        meetCriteria: "Existing criteria",
        declineCriteria: null,
        salaryLatitude: null,
        talkingPoints: null,
      },
    });

    const results = await inOrder(
      [apply(cookie, row.id, MEET_KEY), apply(cookie, row.id, MEET_KEY)],
      sourceRow(row.id),
    );

    for (const result of results) expect(result).toMatchObject({ ok: true });
    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.brief.meetCriteria).toBe(`Existing criteria\n\n${MEET}`);
    expect(record?.version).toBe(2);
    expect(await snapshotCount()).toBe(2);
    expect(await resolved()).toEqual({ [MEET_KEY]: "applied" });
  });

  it("the source row is deleted while an apply waits to consume it — the 400, and the save is undone with it", async () => {
    const { cookie } = await staffSession();
    const row = await draftBriefSource(cookie);

    const [applied] = await inOrder(
      [apply(cookie, row.id, MEET_KEY)],
      sourceRow(row.id),
      async (tx) => {
        await tx.delete(organizationImportSources).where(eq(organizationImportSources.id, row.id));
      },
    );

    expect(statusOf(applied)).toBe(400);
    expect(await getJobBriefRecord(getDb(), context(), jobId)).toBeNull();
    expect(await snapshotCount()).toBe(0);
  });

  it("an apply that lands after the tell page opened refuses that page's save with the conflict, and the applied text stays", async () => {
    const { cookie } = await staffSession();
    const row = await draftBriefSource(cookie);
    const opened = (await runTell(cookie)) as TellLoaderData;
    expect(opened.version).toBe(0);
    const formOf = (view: TellLoaderData, salaryLatitude: string) => ({
      expectedVersion: String(view.version),
      meetCriteria: view.brief?.meetCriteria ?? "",
      declineCriteria: view.brief?.declineCriteria ?? "",
      salaryLatitude,
      talkingPoints: view.brief?.talkingPoints ?? "",
    });

    expect(await runForm(cookie, applyForm(row.id, MEET_KEY))).toMatchObject({ ok: true });
    // The page opened before the apply saves only its salary latitude.
    const stale = await runTell(
      cookie,
      formOf(opened, "Up to 10 million yen for an immediate contributor"),
    );
    expect(statusOf(stale)).toBe(409);
    expect((stale as { data: unknown }).data).toEqual({
      error: "This job's brief was changed somewhere else. Reload the page and try again.",
    });
    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.brief.meetCriteria).toBe(MEET);
    expect(record?.brief.salaryLatitude).toBeNull();
    expect(record?.version).toBe(1);
    expect(await snapshotCount()).toBe(1);
    expect(await resolved()).toEqual({ [MEET_KEY]: "applied" });

    // Reloaded, the page shows the applied text and the same change saves over it.
    const reloaded = (await runTell(cookie)) as TellLoaderData;
    expect(reloaded.brief?.meetCriteria).toBe(MEET);
    expect(
      await runTell(cookie, formOf(reloaded, "Up to 10 million yen for an immediate contributor")),
    ).toEqual({
      ok: true,
      version: 2,
    });
    const after = await getJobBriefRecord(getDb(), context(), jobId);
    expect(after?.brief.meetCriteria).toBe(MEET);
    expect(after?.brief.salaryLatitude).toBe("Up to 10 million yen for an immediate contributor");
  });

  it("an entry already applied answers ok again and writes nothing; an excluded entry is the 400", async () => {
    const { cookie } = await staffSession();
    const row = await draftBriefSource(cookie);
    expect(await runForm(cookie, applyForm(row.id, MEET_KEY))).toMatchObject({ ok: true });

    expect(await runForm(cookie, applyForm(row.id, MEET_KEY))).toMatchObject({ ok: true });
    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.brief.meetCriteria).toBe(MEET);
    expect(record?.version).toBe(1);
    expect(await snapshotCount()).toBe(1);

    const dismiss = new FormData();
    dismiss.set("_action", "resolve-import-entries");
    dismiss.set("sourceId", row.id);
    dismiss.set("entryKey", DECLINE_KEY);
    dismiss.set("resolution", "dismissed");
    expect(await runForm(cookie, dismiss)).toMatchObject({ ok: true });
    expect(statusOf(await runForm(cookie, applyForm(row.id, DECLINE_KEY)))).toBe(400);
    expect((await getJobBriefRecord(getDb(), context(), jobId))?.brief.declineCriteria).toBeNull();
    expect(await snapshotCount()).toBe(1);
    // A posting-side key marked applied by the ledger verb is no brief entry.
    const consume = new FormData();
    consume.set("_action", "resolve-import-entries");
    consume.set("sourceId", row.id);
    consume.set("entryKey", "description");
    consume.set("resolution", "applied");
    expect(await runForm(cookie, consume)).toMatchObject({ ok: true });
    expect(statusOf(await runForm(cookie, applyForm(row.id, "description")))).toBe(400);
  });
});

describe("retry-import-source re-queues only this job's failed row", () => {
  async function failRow(sourceId: string) {
    await markOrgImportSourceProcessing(getDb(), context(), sourceId);
    await markOrgImportSourceFailed(getDb(), context(), sourceId, "fetch_failed");
  }
  function retryForm(sourceId: string): FormData {
    const form = new FormData();
    form.set("_action", "retry-import-source");
    form.set("sourceId", sourceId);
    return form;
  }
  /** Queued `org_import:process_source` payloads, insertion order. */
  async function retryQueue(): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT p.payload FROM graphile_worker.jobs j
          JOIN graphile_worker._private_jobs p ON p.id = j.id
          WHERE j.task_identifier = 'org_import:process_source'
          ORDER BY p.id`,
    );
    return result.rows.map((row) => (row as { payload: Record<string, unknown> }).payload);
  }

  it("returns the row to queued with a fresh ids-only job; the tray polls again", async () => {
    const { cookie } = await staffSession();
    await registerUrl(cookie, "https://example.com/failed");
    const [row] = await listOrgImportSources(getDb(), context(), { jobId });
    if (row === undefined) throw new Error("fixture");
    await failRow(row.id);
    const jobsBefore = (await retryQueue()).length;

    expect(await runForm(cookie, retryForm(row.id))).toMatchObject({ ok: true });

    const [after] = await listOrgImportSources(getDb(), context(), { jobId });
    expect(after).toMatchObject({ id: row.id, status: "queued", error: null, stage: null });
    const payloads = await retryQueue();
    expect(payloads).toHaveLength(jobsBefore + 1);
    expect(payloads.at(-1)).toEqual({ organizationId, sourceId: row.id });
    expect((await runLoader(cookie)).importTray.hasPending).toBe(true);
  });

  it("400s a non-UUID, a drafted row, and a company-face row posted from the brief — zero writes", async () => {
    const { cookie } = await staffSession();
    const drafted = await registerAndDraft(cookie);
    // A failed COMPANY-face row of the same organization: the brief's action never crosses faces.
    const [companyFace] = await createOrgImportSources(getDb(), context(), {
      jobId: null,
      sources: [{ kind: "url", ref: "https://example.com/about", label: "about" }],
    });
    if (companyFace === undefined) throw new Error("fixture");
    await failRow(companyFace.id);
    const jobsBefore = (await retryQueue()).length;

    expect(statusOf(await runForm(cookie, retryForm("not-a-uuid")))).toBe(400);
    expect(statusOf(await runForm(cookie, retryForm(drafted.id)))).toBe(400);
    expect(statusOf(await runForm(cookie, retryForm(companyFace.id)))).toBe(400);

    expect(await retryQueue()).toHaveLength(jobsBefore);
    expect((await listOrgImportSources(getDb(), context(), { jobId }))[0]).toMatchObject({
      id: drafted.id,
      status: "drafted",
    });
    expect((await listOrgImportSources(getDb(), context(), { jobId: null }))[0]).toMatchObject({
      id: companyFace.id,
      status: "failed",
      error: "fetch_failed",
    });
  });
});
