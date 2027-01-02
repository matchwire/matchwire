import { randomUUID } from "node:crypto";
import {
  ASSESSMENT_RUN_LOCALE,
  closeDb,
  endSelection,
  getDb,
  interestNoteDrafts,
  interests,
  jobs,
  llmSpendByLaneForDay,
  markPersonOnboarded,
  matchCards,
  organizations,
  persons,
  recordInterest,
  requisitions,
  setDraftingInstruction,
  setInterestNoteDraft,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  DEFAULT_DRAFTING_INSTRUCTIONS,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { redraftMatchNote } from "../decisions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { checkRewriteRateLimit, draftMatchNoteText } from "../rewrite.server";
import { action as decisionsAction } from "./decisions";
import { action, loader } from "./search-job";

// The two key-dependent seams of the draft request: the Redis-backed rate limiter
// and the generator. Everything between the form post and the database — the
// scene, the instruction, the writer — is the real thing.
vi.mock("../rewrite.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rewrite.server")>();
  return { ...actual, checkRewriteRateLimit: vi.fn(), draftMatchNoteText: vi.fn() };
});
const rateLimitMock = vi.mocked(checkRewriteRateLimit);
const generateMock = vi.mocked(draftMatchNoteText);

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
  rateLimitMock.mockReset();
  rateLimitMock.mockResolvedValue(true);
  generateMock.mockReset();
  generateMock.mockImplementation(async (input) => `Note (${input.instruction})`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Aoba Instruments Ltd." }).returning(),
  ).id;
});

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id, subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  await t.db
    .update(persons)
    .set({
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate" },
        work: [{ name: "Current Employer Ltd.", position: "SRE" }],
        // A match card stands only while the person's intentions keep them in matching.
        mobility: "actively_looking",
      } as unknown as CandidateProfile,
    })
    .where(eq(persons.id, person.id));
  await markPersonOnboarded(getDb(), { personId: person.id });
  return {
    cookie: result.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; "),
    personId: person.id,
  };
}

async function seedJob(publishedAt: Date | null = new Date()): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE",
          description: "Run the platform.",
          hiringOrganization: { name: "Aoba Instruments Ltd." },
          // biome-ignore lint/suspicious/noExplicitAny: partial posting fixture
        } as any,
        publishedAt,
      })
      .returning(),
  ).id;
}

async function runWithI18n<T>(
  request: Request,
  params: Record<string, string>,
  fn: (context: RouterContextProvider) => Promise<T>,
): Promise<T> {
  const context = new RouterContextProvider();
  let result!: T;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await fn(context);
    return new Response(null);
  });
  return result;
}

const form = (fields: Record<string, string>): FormData => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
};

function redraft(cookie: string, jobId: string): Promise<unknown> {
  const request = new Request(`http://localhost/search/${jobId}`, {
    method: "POST",
    body: form({ _action: "redraft", jobId }),
    headers: { cookie, "accept-language": "en" },
  });
  return runWithI18n(request, { jobId }, (context) =>
    action({ request, params: { jobId }, context } as never),
  );
}

function open(cookie: string, jobId: string) {
  const request = new Request(`http://localhost/search/${jobId}`, { headers: { cookie } });
  return runWithI18n(request, { jobId }, (context) =>
    loader({ request, params: { jobId }, context } as never),
  );
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data ?? result;
const drafts = () =>
  t.db
    .select({
      personId: interestNoteDrafts.personId,
      jobId: interestNoteDrafts.jobId,
      body: interestNoteDrafts.body,
    })
    .from(interestNoteDrafts);

const OUTREACH_DEFAULT = DEFAULT_DRAFTING_INSTRUCTIONS.outreach[ASSESSMENT_RUN_LOCALE];
const MATCH_DEFAULT = DEFAULT_DRAFTING_INSTRUCTIONS.match[ASSESSMENT_RUN_LOCALE];
const GENERIC_REFUSAL = { error: "There is a problem with your submission." };

describe("job page drafts use outreach instructions for jobs candidates find themselves", () => {
  it("for a public job without a card, uses current outreach instructions, saves one row per candidate and job, leaves match_cards untouched and prefills the next visit (AC3, AC7)", async () => {
    const session = await candidateSession();
    const jobId = await seedJob();

    expect(dataOf(await redraft(session.cookie, jobId))).toEqual({
      ok: true,
      draft: `Note (${OUTREACH_DEFAULT})`,
    });
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(generateMock.mock.calls[0]?.[0]).toMatchObject({
      jobTitle: "SRE",
      orgName: "Aoba Instruments Ltd.",
      postingDescription: "Run the platform.",
      locale: ASSESSMENT_RUN_LOCALE,
      instruction: OUTREACH_DEFAULT,
    });
    expect(OUTREACH_DEFAULT).not.toBe(MATCH_DEFAULT);
    expect(await drafts()).toEqual([
      { personId: session.personId, jobId, body: `Note (${OUTREACH_DEFAULT})` },
    ]);

    // The person rewrites the instruction; saving prepares nothing, and the
    // next press reads the new text and replaces the same row.
    await setDraftingInstruction(t.db, {
      personId: session.personId,
      moment: "outreach",
      instruction: "Give one reason for your interest in plain language.",
      locale: ASSESSMENT_RUN_LOCALE,
    });
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(dataOf(await redraft(session.cookie, jobId))).toEqual({
      ok: true,
      draft: "Note (Give one reason for your interest in plain language.)",
    });
    expect(await drafts()).toEqual([
      {
        personId: session.personId,
        jobId,
        body: "Note (Give one reason for your interest in plain language.)",
      },
    ]);
    expect(await t.db.select().from(matchCards)).toEqual([]);
    expect(await t.db.select().from(interests)).toEqual([]);

    // The next visit opens the box with it (a pure read).
    expect(await open(session.cookie, jobId)).toMatchObject({
      standing: null,
      outreachDraft: "Note (Give one reason for your interest in plain language.)",
    });
  });

  it("for an open card, uses match instructions and writes only the card draft, leaving interest_note_drafts untouched (AC4)", async () => {
    const session = await candidateSession();
    const jobId = await seedJob();
    await t.db
      .insert(matchCards)
      .values({ personId: session.personId, jobId, organizationId, round: 1, position: 0 });

    expect(dataOf(await redraft(session.cookie, jobId))).toEqual({
      ok: true,
      draft: `Note (${MATCH_DEFAULT})`,
    });
    expect(generateMock.mock.calls[0]?.[0].instruction).toBe(MATCH_DEFAULT);
    expect(first(await t.db.select().from(matchCards)).draft).toBe(`Note (${MATCH_DEFAULT})`);
    expect(await drafts()).toEqual([]);
  });

  it("keeps the outreach draft but leaves it out of the editor while a card is open (AC7)", async () => {
    const session = await candidateSession();
    const jobId = await seedJob();
    await setInterestNoteDraft(t.db, {
      personId: session.personId,
      jobId,
      body: "My opening message",
    });
    await t.db.insert(matchCards).values({
      personId: session.personId,
      jobId,
      organizationId,
      round: 1,
      position: 0,
      draft: "My reply to the match",
      draftGeneratedAt: new Date(),
    });
    // The loader hands both; the page's box picks the card's (search-job.test.tsx).
    expect(await open(session.cookie, jobId)).toMatchObject({
      standing: { draft: "My reply to the match" },
      outreachDraft: "My opening message",
    });
  });

  it("returns the same 400 without generating or writing for unpublished, missing or inactive jobs and existing interest (AC5)", async () => {
    const session = await candidateSession();
    const unpublished = await seedJob(null);
    const interested = await seedJob();
    const sent = new Request(`http://localhost/search/${interested}`, {
      method: "POST",
      body: form({ _action: "record-interest", kind: "interested" }),
      headers: { cookie: session.cookie },
    });
    expect(
      dataOf(
        await runWithI18n(sent, { jobId: interested }, (context) =>
          action({ request: sent, params: { jobId: interested }, context } as never),
        ),
      ),
    ).toMatchObject({ ok: true, verb: "interested" });
    const paused = await seedJob();
    await t.db.insert(requisitions).values({ organizationId, jobId: paused, state: "on_hold" });

    for (const jobId of [unpublished, randomUUID(), interested, paused]) {
      const refused = await redraft(session.cookie, jobId);
      expect(statusOf(refused), jobId).toBe(400);
      expect(dataOf(refused), jobId).toEqual(GENERIC_REFUSAL);
    }
    expect(generateMock).not.toHaveBeenCalled();
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(await drafts()).toEqual([]);
  });

  it("drafts on a standing interest only after the person withdrew from the selection", async () => {
    const session = await candidateSession();
    const jobId = await seedJob();
    const personToken = first(
      await t.db.select().from(persons).where(eq(persons.id, session.personId)),
    ).subjectToken;
    for (const side of [
      { actorToken: personToken, direction: "person_to_job", kind: "interested" },
      { actorToken: randomUUID(), direction: "job_to_person", kind: "offered" },
    ] as const) {
      await recordInterest(t.db, { organizationId }, { ...side, personToken, jobId });
    }
    expect(statusOf(await redraft(session.cookie, jobId))).toBe(400);
    await endSelection(
      t.db,
      { side: "candidate", personId: session.personId },
      { seat: { kind: "job", jobId, personId: session.personId } },
    );
    expect(dataOf(await redraft(session.cookie, jobId))).toMatchObject({ ok: true });
    expect(await open(session.cookie, jobId)).toMatchObject({
      canRenew: true,
      outreachDraft: `Note (${OUTREACH_DEFAULT})`,
    });
  });

  it("preserves drafts on rate limits (429), empty generator results and missing profiles (draft: null) (AC5)", async () => {
    const session = await candidateSession();
    const jobId = await seedJob();
    await setInterestNoteDraft(t.db, { personId: session.personId, jobId, body: "Previous note" });

    rateLimitMock.mockResolvedValue(false);
    const limited = await redraft(session.cookie, jobId);
    expect(statusOf(limited)).toBe(429);
    expect(dataOf(limited)).toEqual({
      error: "Too many requests. Please wait a moment and try again.",
    });
    expect(generateMock).not.toHaveBeenCalled();

    rateLimitMock.mockResolvedValue(true);
    generateMock.mockResolvedValue(null);
    expect(dataOf(await redraft(session.cookie, jobId))).toEqual({ ok: true, draft: null });
    expect((await drafts()).map((row) => row.body)).toEqual(["Previous note"]);

    // No profile to write from (a person who is gone — `resume` is NOT NULL,
    // so a missing profile is a missing person): the same quiet answer, the
    // generator never asked, nothing written.
    generateMock.mockReset();
    expect(await redraftMatchNote({ personId: randomUUID() }, { jobId, outreach: true })).toEqual({
      draft: null,
    });
    expect(generateMock).not.toHaveBeenCalled();
    expect((await drafts()).map((row) => row.body)).toEqual(["Previous note"]);
  });

  it("/decisions redraft returns no_open_card without generating even for public jobs when no card exists (AC5)", async () => {
    const session = await candidateSession();
    const jobId = await seedJob();
    const request = new Request("http://localhost/decisions", {
      method: "POST",
      body: form({ _action: "redraft", jobId }),
      headers: { cookie: session.cookie, "accept-language": "en" },
    });
    const refused = await runWithI18n(request, {}, (context) =>
      decisionsAction({ request, params: {}, context } as never),
    );
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({
      error:
        "This matched job's card is no longer standing. It was already answered, or it left the round.",
    });
    expect(generateMock).not.toHaveBeenCalled();
    expect(await drafts()).toEqual([]);
  });

  it("records one daily draft_request per accepted click with or without a card or result and skips rate-limited and 400 responses", async () => {
    const session = await candidateSession();
    const jobId = await seedJob();
    const actual = await vi.importActual<typeof import("../rewrite.server")>("../rewrite.server");
    const ledger = () => llmSpendByLaneForDay(t.db, new Date());
    // The real generator seam, only its model call replaced — the ledger's
    // default (`getDb()`) is the test database.
    generateMock.mockImplementation((input, deps) =>
      actual.draftMatchNoteText(input, { ...deps, generate: async () => "A short note." }),
    );

    expect(dataOf(await redraft(session.cookie, jobId))).toEqual({
      ok: true,
      draft: "A short note.",
    });
    expect(await ledger()).toEqual([{ lane: "draft_request", count: 1 }]);

    await t.db
      .insert(matchCards)
      .values({ personId: session.personId, jobId, organizationId, round: 1, position: 0 });
    expect(dataOf(await redraft(session.cookie, jobId))).toEqual({
      ok: true,
      draft: "A short note.",
    });
    expect(await ledger()).toEqual([{ lane: "draft_request", count: 2 }]);

    generateMock.mockImplementation((input, deps) =>
      actual.draftMatchNoteText(input, { ...deps, generate: async () => "" }),
    );
    expect(dataOf(await redraft(session.cookie, jobId))).toEqual({ ok: true, draft: null });
    expect(await ledger()).toEqual([{ lane: "draft_request", count: 3 }]);

    rateLimitMock.mockResolvedValue(false);
    expect(statusOf(await redraft(session.cookie, jobId))).toBe(429);
    rateLimitMock.mockResolvedValue(true);
    expect(statusOf(await redraft(session.cookie, await seedJob(null)))).toBe(400);
    expect(await ledger()).toEqual([{ lane: "draft_request", count: 3 }]);
  });

  it("opening the job page generates and writes nothing (AC8)", async () => {
    const session = await candidateSession();
    const jobId = await seedJob();
    expect(await open(session.cookie, jobId)).toMatchObject({
      standing: null,
      outreachDraft: null,
    });
    expect(generateMock).not.toHaveBeenCalled();
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(await drafts()).toEqual([]);
  });
});
