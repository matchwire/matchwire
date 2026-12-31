import { randomUUID } from "node:crypto";
import {
  ASSESSMENT_RUN_LOCALE,
  closeDb,
  getInterestNoteDraft,
  jobs,
  listPersonMatchCards,
  matchCards,
  organizations,
  persons,
  recordInterest,
  setDraftingInstruction,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  type CandidateProfile,
  DEFAULT_DRAFTING_INSTRUCTIONS,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { redraftMatchNote } from "../decisions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { checkRewriteRateLimit } from "../rewrite.server";
import { action } from "./decisions";

// The Redis-backed rate limiter is the one key-dependent seam the redraft
// route touches before the generator; the generator itself is reached only
// through the seam's own `null` degrade here (no API key in the lane).
vi.mock("../rewrite.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rewrite.server")>();
  return { ...actual, checkRewriteRateLimit: vi.fn() };
});
const rateLimitMock = vi.mocked(checkRewriteRateLimit);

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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  rateLimitMock.mockReset();
  rateLimitMock.mockResolvedValue(true);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Aoba Instruments Ltd." }).returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{
  cookie: string;
  personId: string;
  personToken: string;
}> {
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
        desiredLocations: ["JP-13"],
        mobility: "actively_looking",
      } as unknown as CandidateProfile,
      onboardedAt: new Date("2026-08-01T00:00:00Z"),
    })
    .where(eq(persons.id, person.id));
  return {
    cookie: cookieOf(result.headers),
    personId: person.id,
    personToken: person.subjectToken,
  };
}

/** One published job of the fixture company with an open card for the person. */
async function seedCard(personId: string): Promise<string> {
  const jobId = first(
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
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await t.db.insert(matchCards).values({ personId, jobId, organizationId, round: 1, position: 0 });
  return jobId;
}

async function post(cookie: string, fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/decisions", {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data ?? result;

describe("the redraft and the note polish of /decisions", () => {
  it("rejects inactive draft cards with no_open_card and rate limits with rewrite wording (AC10)", async () => {
    const session = await candidateSession();
    const refused = await post(session.cookie, { _action: "redraft", jobId: randomUUID() });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({
      error:
        "This matched job's card is no longer standing. It was already answered, or it left the round.",
    });
    rateLimitMock.mockResolvedValue(false);
    const jobId = await seedCard(session.personId);
    const limited = await post(session.cookie, { _action: "redraft", jobId });
    expect(statusOf(limited)).toBe(429);
    expect(dataOf(limited)).toEqual({
      error: "Too many requests. Please wait a moment and try again.",
    });
    expect(first(await t.db.select().from(matchCards)).draft).toBeNull();
  });

  it("uses current instructions on draft requests without changing existing drafts when instructions are saved", async () => {
    const session = await candidateSession();
    const jobId = await seedCard(session.personId);
    const generate = vi.fn(async (input: { instruction: string }) => `Note (${input.instruction})`);
    const session_ = { personId: session.personId };

    // No row: the default of the language the draft is written in.
    expect(await redraftMatchNote(session_, { jobId }, { draft: { generate } })).toEqual({
      draft: `Note (${DEFAULT_DRAFTING_INSTRUCTIONS.match[ASSESSMENT_RUN_LOCALE]})`,
    });
    expect(generate.mock.calls[0]?.[0].instruction).toBe(
      DEFAULT_DRAFTING_INSTRUCTIONS.match[ASSESSMENT_RUN_LOCALE],
    );

    // Saving an instruction prepares nothing: the standing card's draft is the same before and after.
    const before = first(await t.db.select().from(matchCards)).draft;
    await setDraftingInstruction(t.db, {
      personId: session.personId,
      moment: "match",
      instruction: "Use a polite tone and mention one goal after joining.",
      locale: ASSESSMENT_RUN_LOCALE,
    });
    expect(first(await t.db.select().from(matchCards)).draft).toBe(before);

    // The next press reads the new instruction and rewrites that one card.
    generate.mockClear();
    expect(await redraftMatchNote(session_, { jobId }, { draft: { generate } })).toEqual({
      draft: "Note (Use a polite tone and mention one goal after joining.)",
    });
    expect(generate.mock.calls[0]?.[0].instruction).toBe(
      "Use a polite tone and mention one goal after joining.",
    );
    expect(first(await t.db.select().from(matchCards)).draft).toBe(
      "Note (Use a polite tone and mention one goal after joining.)",
    );
  });

  it("creates an outside-batch proposal draft only on request and prefills the next read for that person and job", async () => {
    const session = await candidateSession();
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Platform Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Platform Engineer",
            description: "Build the platform.",
            hiringOrganization: { name: "Aoba Instruments Ltd." },
            // biome-ignore lint/suspicious/noExplicitAny: partial posting fixture
          } as any,
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await seedEngineExposure(t.db, { organizationId }, { personToken: session.personToken, jobId });
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken: session.personToken,
        jobId,
      },
    );
    const generate = vi.fn(async (input: { instruction: string }) => `Note (${input.instruction})`);
    // The arrival and the read generate nothing: the card's box opens empty.
    const cardOf = async () =>
      (await listPersonMatchCards(t.db, { personId: session.personId })).find(
        (card) => card.jobId === jobId,
      );
    expect(await cardOf()).toMatchObject({ origin: "proposal", draft: null });
    expect(await getInterestNoteDraft(t.db, { personId: session.personId, jobId })).toBeNull();
    expect(generate).not.toHaveBeenCalled();

    // The press from /decisions (no `outreach`): the match scene's instruction, kept per (person, job).
    const drafted = `Note (${DEFAULT_DRAFTING_INSTRUCTIONS.match[ASSESSMENT_RUN_LOCALE]})`;
    expect(
      await redraftMatchNote({ personId: session.personId }, { jobId }, { draft: { generate } }),
    ).toEqual({ draft: drafted });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await t.db.select().from(matchCards)).toHaveLength(0);
    expect((await getInterestNoteDraft(t.db, { personId: session.personId, jobId }))?.body).toBe(
      drafted,
    );
    expect((await cardOf())?.draft).toBe(drafted);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("allows interest.note through candidate rewrite-field checks on /decisions (AC9)", async () => {
    const session = await candidateSession();
    rateLimitMock.mockResolvedValue(false);
    // The candidate gate reached the seam (the limiter answered) — the
    // field is in the closed vocabulary, and the refusal is the limiter's.
    const limited = await post(session.cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "interest.note",
      text: "I am interested in your company",
    });
    expect(statusOf(limited)).toBe(429);
    const unknownField = await post(session.cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "interest.secret",
      text: "x",
    });
    expect(statusOf(unknownField)).toBe(400);
  });
});
