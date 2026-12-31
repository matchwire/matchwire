import { randomUUID } from "node:crypto";
import {
  closeDb,
  interests,
  jobs,
  matchCards,
  organizations,
  persons,
  recordInterest,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./decisions";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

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

async function cardRows(personId: string) {
  return await t.db
    .select({ answer: matchCards.answer, answeredAt: matchCards.answeredAt })
    .from(matchCards)
    .where(eq(matchCards.personId, personId));
}

describe("the match arm of /decisions", () => {
  it("records interest with a note, collapses the card and reopens it on withdrawal (AC7)", async () => {
    const session = await candidateSession();
    const jobId = await seedCard(session.personId);
    const result = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId,
      answer: "interested",
      note: "  I am interested in your infrastructure renewal.  ",
    });
    expect(dataOf(result)).toEqual({ ok: true });
    const rows = await t.db.select().from(interests);
    expect(rows.map((row) => [row.kind, row.note])).toEqual([
      ["interested", "I am interested in your infrastructure renewal."],
    ]);
    expect(await cardRows(session.personId)).toMatchObject([{ answer: "interested" }]);

    const undone = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId,
      answer: "undo",
      undone: "interested",
    });
    expect(dataOf(undone)).toEqual({ ok: true });
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual([
      "interested",
      "withdrawn",
    ]);
    const after = await cardRows(session.personId);
    expect(after.filter((row) => row.answeredAt === null)).toHaveLength(1);
    expect(after.filter((row) => row.answer === "interested")).toHaveLength(1);
    // Nothing left to undo: a second press refuses and writes nothing.
    const again = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId,
      answer: "undo",
      undone: "interested",
    });
    expect(statusOf(again)).toBe(400);
    expect(dataOf(again)).toEqual({ refused: "no_open_card" });
    expect(await t.db.select().from(interests)).toHaveLength(2);
  });

  it("omits empty notes and rejects undo after mutual interest with already_mutual (AC7, AC4)", async () => {
    const session = await candidateSession();
    const jobId = await seedCard(session.personId);
    await seedEngineExposure(t.db, { organizationId }, { personToken: session.personToken, jobId });
    const result = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId,
      answer: "interested",
      note: "   ",
    });
    expect(dataOf(result)).toEqual({ ok: true });
    expect(first(await t.db.select().from(interests)).note).toBeNull();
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
    const undone = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId,
      answer: "undo",
      undone: "interested",
    });
    expect(statusOf(undone)).toBe(400);
    expect(dataOf(undone)).toEqual({ refused: "already_mutual" });
    expect(await t.db.select().from(interests)).toHaveLength(2);
  });

  it("rejects stale undo with no_open_card without writing when the latest answer differs", async () => {
    const session = await candidateSession();
    const jobId = await seedCard(session.personId);
    expect(
      dataOf(
        await post(session.cookie, { _action: "decide", kind: "match", jobId, answer: "passed" }),
      ),
    ).toEqual({ ok: true });
    // The stale tab's Express interest: no open card, the interest rides the plain choke.
    expect(
      dataOf(
        await post(session.cookie, {
          _action: "decide",
          kind: "match",
          jobId,
          answer: "interested",
        }),
      ),
    ).toEqual({ ok: true });
    const undone = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId,
      answer: "undo",
      undone: "interested",
    });
    expect(statusOf(undone)).toBe(400);
    expect(dataOf(undone)).toEqual({ refused: "no_open_card" });
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual(["interested"]);
    expect(await cardRows(session.personId)).toMatchObject([{ answer: "passed" }]);
  });

  it("records passing without adding interests, reopens on undo and rejects missing cards (AC8)", async () => {
    const session = await candidateSession();
    const jobId = await seedCard(session.personId);
    const passed = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId,
      answer: "passed",
    });
    expect(dataOf(passed)).toEqual({ ok: true });
    expect(await cardRows(session.personId)).toMatchObject([{ answer: "passed" }]);
    expect(await t.db.select().from(interests)).toHaveLength(0);
    const undone = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId,
      answer: "undo",
      undone: "passed",
    });
    expect(dataOf(undone)).toEqual({ ok: true });
    expect(
      (await cardRows(session.personId)).filter((row) => row.answeredAt === null),
    ).toHaveLength(1);
    expect(await t.db.select().from(interests)).toHaveLength(0);
    const never = await post(session.cookie, {
      _action: "decide",
      kind: "match",
      jobId: randomUUID(),
      answer: "passed",
    });
    expect(statusOf(never)).toBe(400);
    expect(dataOf(never)).toEqual({ refused: "no_open_card" });
  });
});

describe("the company's proposal on the match arm of /decisions", () => {
  async function seedJobOnly(): Promise<string> {
    return first(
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
  }
  async function propose(personToken: string, jobId: string): Promise<void> {
    await seedEngineExposure(t.db, { organizationId }, { personToken, jobId });
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken,
        jobId,
        occurredAt: new Date(Date.now() - 60_000),
      },
    );
  }
  const decide = (cookie: string, jobId: string, fields: Record<string, string>) =>
    post(cookie, { _action: "decide", kind: "match", jobId, ...fields });

  it("returns mutual for proposed jobs inside or outside the batch and rejects undo with already_mutual", async () => {
    const session = await candidateSession();
    const inRound = await seedCard(session.personId);
    const outside = await seedJobOnly();
    await propose(session.personToken, inRound);
    await propose(session.personToken, outside);
    for (const jobId of [inRound, outside]) {
      const result = await decide(session.cookie, jobId, {
        answer: "interested",
        note: "I am interested in your infrastructure renewal.",
      });
      expect(dataOf(result)).toEqual({ ok: true, mutual: true, final: true });
      const undone = await decide(session.cookie, jobId, { answer: "undo", undone: "interested" });
      expect(statusOf(undone)).toBe(400);
    }
    expect(
      await decide(session.cookie, inRound, { answer: "undo", undone: "interested" }).then(dataOf),
    ).toEqual({ refused: "already_mutual" });
    expect(await cardRows(session.personId)).toMatchObject([{ answer: "interested" }]);
    expect(
      (await t.db.select().from(interests))
        .filter((row) => row.direction === "person_to_job")
        .map((row) => [row.kind, row.note]),
    ).toEqual([
      ["interested", "I am interested in your infrastructure renewal."],
      ["interested", "I am interested in your infrastructure renewal."],
    ]);
  });

  it("returns final for declined proposals and no_open_card on undo", async () => {
    const session = await candidateSession();
    const proposed = await seedCard(session.personId);
    await propose(session.personToken, proposed);
    const outside = await seedJobOnly();
    await propose(session.personToken, outside);
    for (const jobId of [proposed, outside]) {
      expect(dataOf(await decide(session.cookie, jobId, { answer: "passed" }))).toEqual({
        ok: true,
        final: true,
      });
      const undone = await decide(session.cookie, jobId, { answer: "undo", undone: "passed" });
      expect(statusOf(undone)).toBe(400);
      expect(dataOf(undone)).toEqual({ refused: "no_open_card" });
    }
  });
});
