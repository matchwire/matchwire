import { randomUUID } from "node:crypto";
import {
  closeDb,
  frameConsultationDismissals,
  impressions,
  interests,
  jobs,
  organizations,
  persons,
  replaceMatchRankings,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile, JobPosting } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { FRAME_CONSULT_SURFACE } from "../decisions.server";
import { CANDIDATE_DECISIONS_HREF } from "../lib/candidate-home";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./decision-detail";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;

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
    .select({ id: persons.id, subjectToken: persons.subjectToken, resume: persons.resume })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  // The person's frame: salary ≥ ¥6,000,000/year — one conditioned axis.
  await t.db
    .update(persons)
    .set({
      resume: {
        ...(person.resume as CandidateProfile),
        desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
      } as CandidateProfile,
    })
    .where(eq(persons.id, person.id));
  return {
    cookie: cookieOf(result.headers),
    personId: person.id,
    personToken: person.subjectToken,
  };
}

/** Three published postings outside the salary axis alone, ranked 0..2 for the person. */
async function seedSalaryOutsiders(personId: string): Promise<string[]> {
  const organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  const jobIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const title = `Salary-out ${i}`;
    jobIds.push(
      first(
        await t.db
          .insert(jobs)
          .values({
            organizationId,
            title,
            posting: {
              schemaVersion: JOB_POSTING_VERSION,
              title,
              description: "Hiring an engineer to design and run payment infrastructure.",
              hiringOrganization: { name: "Acme Ltd." },
              baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" },
            } as JobPosting,
            publishedAt: new Date("2026-01-01T00:00:00Z"),
          })
          .returning(),
      ).id,
    );
  }
  await replaceMatchRankings(
    t.db,
    { direction: "person_to_job", sourceId: personId },
    jobIds.map((jobId, rank) => ({
      counterpartId: jobId,
      rank,
      forwardScore: 0.8,
      fusedScore: 0.05,
      rankingCount: 2,
      retrievers: ["dense", "bm25"],
      sections: [{ section: "skills", weight: 0.05, snippet: `evidence ${rank}` }],
      profileVersion: null,
      jobVersion: 1,
      rankerVersion: "content-rrf-v1",
      computedAt: new Date("2026-01-02T00:00:00Z"),
    })),
  );
  return jobIds;
}

/** Run the seat's loader as the router would (panel read — the shell gates are chrome, not authorization). */
async function runLoader(cookie: string, axis: string): Promise<unknown> {
  const request = new Request(`http://localhost/decisions/frame/${axis}?_panel=1`, {
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: { kind: "frame", ref: axis } } as never);
    return new Response(null);
  });
  return result;
}

/** Run the seat's action as the router would. */
async function runAction(cookie: string, axis: string, form: FormData): Promise<unknown> {
  const request = new Request(`http://localhost/decisions/frame/${axis}`, {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: { kind: "frame", ref: axis } } as never);
    return new Response(null);
  });
  return result;
}

const viewOf = (result: unknown) =>
  (result as { view: { kind: string; jobs?: { jobId: string }[] } | null }).view;

async function dismissalRows(personId: string) {
  return await t.db
    .select({ axis: frameConsultationDismissals.axis })
    .from(frameConsultationDismissals)
    .where(eq(frameConsultationDismissals.personId, personId));
}

describe("frame seat loader (AC11 — exposure through the choke)", () => {
  it("returns the axis's kept-out jobs and logs each shown row as web:frame-consult impressions, display order", async () => {
    const { cookie, personId, personToken } = await candidateSession();
    const jobIds = await seedSalaryOutsiders(personId);

    const view = viewOf(await runLoader(cookie, "salary"));
    expect(view?.kind).toBe("frame");
    expect(view?.jobs?.map((job) => job.jobId)).toEqual(jobIds);

    const logged = await t.db
      .select({
        itemRef: impressions.itemRef,
        rank: impressions.rank,
        surface: impressions.surface,
      })
      .from(impressions)
      .where(eq(impressions.viewerToken, personToken));
    const frameRows = logged.filter((row) => row.surface === FRAME_CONSULT_SURFACE);
    expect(frameRows.map((row) => row.itemRef)).toEqual(jobIds);
    expect(frameRows.map((row) => row.rank)).toEqual([0, 1, 2]);
  });

  it("an axis hiding nothing and a garbage token both answer the indistinguishable 404 (and log nothing)", async () => {
    const { cookie, personId, personToken } = await candidateSession();
    await seedSalaryOutsiders(personId);

    const empty = (await runLoader(cookie, "workstyle")) as {
      init?: { status?: number };
      data?: { view: unknown };
    };
    expect(empty.init?.status).toBe(404);
    const garbage = (await runLoader(cookie, "band")) as { init?: { status?: number } };
    expect(garbage.init?.status).toBe(404);

    const logged = await t.db
      .select({ surface: impressions.surface })
      .from(impressions)
      .where(eq(impressions.viewerToken, personToken));
    expect(logged.filter((row) => row.surface === FRAME_CONSULT_SURFACE)).toEqual([]);
  });
});

describe("frame seat action (AC7/AC12 — every answer writes the one dismissal row)", () => {
  it("records the axis dismissal and returns to the queue", async () => {
    const { cookie, personId } = await candidateSession();
    await seedSalaryOutsiders(personId);

    const form = new FormData();
    form.set("_action", "frame-dismiss");
    const result = (await runAction(cookie, "salary", form)) as Response;
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe(CANDIDATE_DECISIONS_HREF);
    expect(await dismissalRows(personId)).toEqual([{ axis: "salary" }]);
  });

  it("opens /conditions focused on the blocking dimension and records dismissal", async () => {
    const { cookie, personId } = await candidateSession();
    await seedSalaryOutsiders(personId);

    const form = new FormData();
    form.set("_action", "frame-revisit");
    const result = (await runAction(cookie, "salary", form)) as Response;
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe("/conditions?focus=salary");
    expect(await dismissalRows(personId)).toEqual([{ axis: "salary" }]);
  });

  it("records interest in one job, writes the dismissal and removes the job from the decision", async () => {
    const { cookie, personId, personToken } = await candidateSession();
    const jobIds = await seedSalaryOutsiders(personId);
    const target = jobIds[0] as string;

    const form = new FormData();
    form.set("_action", "frame-interest");
    form.set("jobId", target);
    const result = (await runAction(cookie, "salary", form)) as Response;
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe(CANDIDATE_DECISIONS_HREF);

    const verb = await t.db
      .select({ kind: interests.kind, jobId: interests.jobId })
      .from(interests)
      .where(eq(interests.personToken, personToken));
    expect(verb).toEqual([{ kind: "interested", jobId: target }]);
    expect(await dismissalRows(personId)).toEqual([{ axis: "salary" }]);

    // The answered job is out of the axis's evidence on the very next read.
    const view = viewOf(await runLoader(cookie, "salary"));
    expect(view?.jobs?.map((job) => job.jobId)).toEqual(jobIds.slice(1));
  });

  it("refuses an unknown op, a garbage axis, and a garbage job id with zero writes", async () => {
    const { cookie, personId, personToken } = await candidateSession();
    await seedSalaryOutsiders(personId);

    const bad = new FormData();
    bad.set("_action", "frame-approve");
    const refusal = (await runAction(cookie, "salary", bad)) as { init?: { status?: number } };
    expect(refusal.init?.status).toBe(400);

    const badAxis = new FormData();
    badAxis.set("_action", "frame-dismiss");
    const axisRefusal = (await runAction(cookie, "band", badAxis)) as {
      init?: { status?: number };
    };
    expect(axisRefusal.init?.status).toBe(400);

    const badJob = new FormData();
    badJob.set("_action", "frame-interest");
    badJob.set("jobId", "not-a-uuid");
    const jobRefusal = (await runAction(cookie, "salary", badJob)) as {
      init?: { status?: number };
    };
    expect(jobRefusal.init?.status).toBe(400);

    expect(await dismissalRows(personId)).toEqual([]);
    expect(
      await t.db
        .select({ id: interests.id })
        .from(interests)
        .where(eq(interests.personToken, personToken)),
    ).toEqual([]);
  });
});
