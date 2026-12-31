import { randomUUID } from "node:crypto";
import {
  candidacies,
  candidacyTransitions,
  closeDb,
  findOpenThreadForPair,
  getDb,
  interests,
  jobs,
  listDecidedRecordsPage,
  markPersonOnboarded,
  openThread,
  organizations,
  orgMemberships,
  type Person,
  persons,
  postMessage,
  recordInterest,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "./auth/candidate-actions.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { loader as applicationDetailLoader } from "./routes/application-detail";
import { action as engagementAction, loader as engagementLoader } from "./routes/engagement-detail";
import { loader as homeLoader } from "./routes/home";

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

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
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
});

interface SignedInCandidate {
  cookie: string;
  personId: string;
  subjectToken: string;
}

async function signedInCandidate(): Promise<SignedInCandidate> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password: "correct horse battery" },
  );
  const hasSignUpFailed = !("ok" in result && result.ok);
  if (hasSignUpFailed) throw new Error("sign-up failed");
  const cookie = result.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const rows = await t.db
    .select()
    .from(persons)
    .where(eq(persons.email, email))
    .orderBy(asc(persons.createdAt), asc(persons.id));
  const person = rows.at(-1);
  if (person === undefined) throw new Error("sign-up anchored no person");
  // These ledger fixtures are already onboarded so the profile gate does not
  // replace the route under test.
  await markPersonOnboarded(getDb(), { personId: person.id });
  return { cookie, personId: person.id, subjectToken: person.subjectToken };
}

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
}

async function seedJob(title = "Founding Engineer"): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** A mutual scout engagement (thread + both-side interested), no candidacy. */
async function seedMutualConversation(
  session: SignedInCandidate,
): Promise<{ threadId: string; jobId: string }> {
  const employer = await seedPerson("Hana Recruiter");
  // The seated staff member holds the company's voice as an admin.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  const jobId = await seedJob();
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: session.personId, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "I saw your profile and wanted to get in touch.",
    },
    "employer",
  );
  await seedEngineExposure(t.db, { organizationId }, { personToken: session.subjectToken, jobId });
  await recordInterest(
    t.db,
    { organizationId },
    {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: session.subjectToken,
      jobId,
    },
  );
  await recordInterest(
    t.db,
    { organizationId },
    {
      actorToken: session.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: session.subjectToken,
      jobId,
    },
  );
  return { threadId: thread.id, jobId };
}

/**
 * A mutual interest pair with no candidacy, formed through the single
 * writer — the completion auto-opens the pair's empty conversation
 * (ADR-0142), returned as `threadId`.
 */
async function seedMutualInterestPair(
  session: SignedInCandidate,
): Promise<{ jobId: string; threadId: string }> {
  const employer = await seedPerson("Hana Recruiter");
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  const jobId = await seedJob("Search Engineer");
  await seedEngineExposure(t.db, { organizationId }, { personToken: session.subjectToken, jobId });
  await recordInterest(
    t.db,
    { organizationId },
    {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: session.subjectToken,
      jobId,
    },
  );
  const completed = await recordInterest(
    t.db,
    { organizationId },
    {
      actorToken: session.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: session.subjectToken,
      jobId,
    },
  );
  // The pair's one chat: opened by this mutual, or — for a person already
  // talking to this company — turned to this job.
  const threadId =
    completed.openedThread?.id ??
    (await findOpenThreadForPair(t.db, { organizationId, personId: session.personId }))?.id;
  if (threadId === undefined) throw new Error("expected the pair's conversation");
  return { jobId, threadId };
}

/** Run a loader/action inside the real i18n middleware (getInstance(context)). */
async function runWithI18n<T>(
  request: Request,
  params: Record<string, string>,
  fn: (context: RouterContextProvider) => Promise<T>,
): Promise<T> {
  const context = new RouterContextProvider();
  let result!: T;
  await (
    i18nextMiddleware as unknown as (
      args: { request: Request; context: RouterContextProvider; params: Record<string, string> },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
  )({ request, context, params }, async () => {
    result = await fn(context);
    return undefined;
  });
  return result;
}

type Unwrapped<T> = T extends { type: string; data: infer D } ? D : T;

function payloadOf<T>(result: T): Unwrapped<T> {
  const isWrappedData =
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    (result as { type: unknown }).type === "DataWithResponseInit";
  if (isWrappedData) {
    return (result as unknown as { data: Unwrapped<T> }).data;
  }
  return result as Unwrapped<T>;
}

const loadEngagement = async (cookie: string, jobId: string) => {
  const url = `http://localhost/engagements/${jobId}`;
  return runWithI18n(new Request(url, { headers: { cookie } }), { jobId }, (context) =>
    engagementLoader({
      request: new Request(url, { headers: { cookie } }),
      params: { jobId },
      context,
    } as never),
  );
};

const postEngagement = async (cookie: string, jobId: string, actionName: string) => {
  const url = `http://localhost/engagements/${jobId}`;
  const body = new FormData();
  body.set("_action", actionName);
  return payloadOf(
    await runWithI18n(new Request(url, { headers: { cookie } }), { jobId }, (context) =>
      engagementAction({
        request: new Request(url, { method: "POST", body, headers: { cookie } }),
        params: { jobId },
        context,
      } as never),
    ),
  );
};

const personInterests = async (personToken: string, jobId: string) =>
  t.db
    .select()
    .from(interests)
    .where(
      and(
        eq(interests.organizationId, organizationId),
        eq(interests.personToken, personToken),
        eq(interests.jobId, jobId),
        eq(interests.direction, "person_to_job"),
      ),
    )
    .orderBy(asc(interests.occurredAt), asc(interests.id));

describe("engagement loader", () => {
  it("returns 200 with timeline and via=apply for applications and identical 404s for invalid, foreign and unmatched scout references", async () => {
    const session = await signedInCandidate();
    const jobId = await seedJob();
    await openCandidacyForTest(t.db, { personId: session.personId, jobId });

    const loaded = payloadOf(await loadEngagement(session.cookie, jobId));
    expect(loaded.timeline).toMatchObject({ jobId, via: "apply", ended: false });

    // An invalid UUID fails pre-validation before the DB is touched.
    await expect(loadEngagement(session.cookie, "garbage")).rejects.toMatchObject({
      init: { status: 404 },
    });
    // A nonexistent job.
    await expect(loadEngagement(session.cookie, randomUUID())).rejects.toMatchObject({
      init: { status: 404 },
    });
    // Another person's engagement under a different session.
    const stranger = await signedInCandidate();
    await expect(loadEngagement(stranger.cookie, jobId)).rejects.toMatchObject({
      init: { status: 404 },
    });

    // An unestablished scout: the candidate has no strong verb, though company interest exists as in the real
    // flow. It belongs in the conversation rooms and the decision queue, not in the engagement ledger.
    const employer = await seedPerson("Hana Recruiter");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" });
    const untriagedJob = await seedJob();
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      subject: { kind: "job", ref: untriagedJob },
      participants: [
        { personId: session.personId, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: session.subjectToken, jobId: untriagedJob },
    );
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: session.subjectToken,
        jobId: untriagedJob,
      },
    );
    await expect(loadEngagement(session.cookie, untriagedJob)).rejects.toMatchObject({
      init: { status: 404 },
    });
  });

  it("returns 200 with an automatic thread for mutual interest without a candidacy and 404 for one-sided interest", async () => {
    const session = await signedInCandidate();
    const { jobId, threadId } = await seedMutualInterestPair(session);

    const loaded = payloadOf(await loadEngagement(session.cookie, jobId));
    expect(loaded.timeline).toMatchObject({
      jobId,
      via: "interest",
      ended: false,
      stage: "scheduling",
      nextActor: "their_agent",
      threadId,
      candidacyId: null,
      appliedAt: null,
    });

    // One-sided interest from the candidate with no thread is an indistinguishable 404.
    const oneSidedJob = await seedJob();
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: session.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: session.subjectToken,
        jobId: oneSidedJob,
      },
    );
    await expect(loadEngagement(session.cookie, oneSidedJob)).rejects.toMatchObject({
      init: { status: 404 },
    });
  });
});

describe("withdrawal dispatch", () => {
  it("uses withdrawApplication after two-step confirmation and offers no undo for a withdrawn candidacy", async () => {
    const session = await signedInCandidate();
    const jobId = await seedJob();
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: session.personId,
      jobId,
    });

    const result = await postEngagement(session.cookie, jobId, "withdraw");
    // `undo: null` means the client shows no undo toast for this terminal transition.
    expect(result).toMatchObject({ ok: true, undo: null });

    const [row] = await t.db.select().from(candidacies).where(eq(candidacies.id, candidacy.id));
    expect(row?.state).toBe("withdrawn");

    // The completed engagement remains available in the ledger.
    const loaded = payloadOf(await loadEngagement(session.cookie, jobId));
    expect(loaded.timeline).toMatchObject({ ended: true, stage: null });

    const [transition] = await t.db
      .select()
      .from(candidacyTransitions)
      .where(eq(candidacyTransitions.candidacyId, candidacy.id));
    expect(transition).toMatchObject({ toState: "withdrawn", actorToken: session.subjectToken });
    const log = await listDecidedRecordsPage(t.db, { personId: session.personId });
    expect(log.entries.filter((entry) => entry.recordType === "continue")).toMatchObject([
      { ref: transition?.id },
    ]);
  });

  it("rejects forged withdraw and undo-pass with 400 for conversation-only entries, preserving interests and ended: false", async () => {
    const session = await signedInCandidate();
    const { jobId } = await seedMutualConversation(session);
    const before = (await personInterests(session.subjectToken, jobId)).map((row) => row.kind);
    expect(before).toEqual(["interested"]);

    // A candidacy-less engagement is a mutual pair, and mutual interest is a
    // fixed fact the candidate cannot dissolve (D-059): the retired arms answer
    // with the unknown-verb 400 and write nothing.
    const result = await postEngagement(session.cookie, jobId, "withdraw");
    expect(result).toEqual({ error: "There is a problem with your submission." });
    const undone = await postEngagement(session.cookie, jobId, "undo-pass");
    expect(undone).toEqual({ error: "There is a problem with your submission." });

    expect((await personInterests(session.subjectToken, jobId)).map((row) => row.kind)).toEqual(
      before,
    );
    expect(payloadOf(await loadEngagement(session.cookie, jobId)).timeline).toMatchObject({
      ended: false,
      // Arm-based via (ADR-0142): a candidacy-less thread row is a mutual
      // pair and reads "interest".
      via: "interest",
    });
  });

  it("preserves mutual interest on automatically opened threads despite forged withdraw and undo-pass", async () => {
    const session = await signedInCandidate();
    const { jobId } = await seedMutualInterestPair(session);

    await postEngagement(session.cookie, jobId, "withdraw");
    await postEngagement(session.cookie, jobId, "undo-pass");

    expect(payloadOf(await loadEngagement(session.cookie, jobId)).timeline).toMatchObject({
      ended: false,
      via: "interest",
      stage: "scheduling",
    });
  });
});

describe("302 redirect from /applications/:candidacyId", () => {
  const loadApplicationDetail = async (cookie: string, candidacyId: string) => {
    const url = `http://localhost/applications/${candidacyId}`;
    return runWithI18n(new Request(url, { headers: { cookie } }), { candidacyId }, (context) =>
      applicationDetailLoader({
        request: new Request(url, { headers: { cookie } }),
        params: { candidacyId },
        context,
      } as never),
    );
  };

  it("redirects owned candidacies to /engagements/:jobId with 302 and returns 404 for others", async () => {
    const session = await signedInCandidate();
    const jobId = await seedJob();
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: session.personId,
      jobId,
    });

    const redirected = await loadApplicationDetail(session.cookie, candidacy.id).then(
      () => {
        throw new Error("expected a redirect throw");
      },
      (thrown: Response) => thrown,
    );
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBe(`/engagements/${jobId}`);

    const stranger = await signedInCandidate();
    await expect(loadApplicationDetail(stranger.cookie, candidacy.id)).rejects.toMatchObject({
      init: { status: 404 },
    });
  });
});

describe("home loader board data", () => {
  it("groups mutual interest cards with scouts under scheduling", async () => {
    const session = await signedInCandidate();
    const conversation = await seedMutualConversation(session);
    const pair = await seedMutualInterestPair(session);

    const loaded = payloadOf(
      await runWithI18n(
        new Request("http://localhost/", { headers: { cookie: session.cookie } }),
        {},
        (context) =>
          homeLoader({
            request: new Request("http://localhost/", { headers: { cookie: session.cookie } }),
            params: {},
            context,
          } as never),
      ),
    );
    if (loaded.view !== "candidate") throw new Error("expected the candidate home");
    expect(loaded.engagements).toHaveLength(2);
    const byJob = new Map(loaded.engagements.map((entry) => [entry.jobId, entry]));
    expect(byJob.get(pair.jobId)).toMatchObject({
      via: "interest",
      stage: "scheduling",
      nextActor: "their_agent",
      // The pair's auto-opened conversation rides the card (ADR-0142).
      threadId: pair.threadId,
    });
    expect(byJob.get(conversation.jobId)).toMatchObject({ via: "interest", stage: "scheduling" });
  });
});
