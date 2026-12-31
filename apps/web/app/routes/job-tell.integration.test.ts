import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  evaluationRequestItems,
  evaluationRequests,
  getDb,
  getJobBrief,
  getJobBriefRecord,
  jobBriefVersions,
  jobs,
  occupations,
  organizations,
  persons,
  publishJobPosting,
  upsertOccupationVocabulary,
  saveJobBrief,
  staffRecordViewer,
  transitionCandidacy,
  transitionRequisition,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  briefGuideResultSchema,
  JOB_BRIEF_GUIDE_POINTS,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { checkBriefGuideRateLimit, runBriefGuide } from "../brief-guide.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import { checkRewriteRateLimit, rewriteText } from "../rewrite.server";
import { derivedFilledJob, PUBLISHABLE_POSTING } from "../testing/derived-filled-job";
import { loader as jsonldLoader } from "./job-jsonld";
import { action, loader } from "./job-tell";
import { loader as searchJobLoader } from "./search-job";
import { loader as searchLoader } from "./search";

// Exercise the rewrite action for real while mocking only the key-dependent
// LLM seam and Redis-backed rate limiter.
vi.mock("../rewrite.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rewrite.server")>();
  return { ...actual, rewriteText: vi.fn(), checkRewriteRateLimit: vi.fn() };
});
const rewriteTextMock = vi.mocked(rewriteText);
const rateLimitMock = vi.mocked(checkRewriteRateLimit);

// The guide action gets the same treatment: real route, mocked LLM seam.
vi.mock("../brief-guide.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../brief-guide.server")>();
  return { ...actual, runBriefGuide: vi.fn(), checkBriefGuideRateLimit: vi.fn() };
});
const guideMock = vi.mocked(runBriefGuide);
const guideRateMock = vi.mocked(checkBriefGuideRateLimit);

/**
 * With a real database (ADR-0056), private brief saves pass raw form strings
 * through the contract (trim, empty→null) and the tell page reloads the same
 * stored brief; an all-empty save and the whole-document replace of the job's
 * single row are `packages/db`'s job-briefs tests. Closed jobs are refused by
 * both the route pre-guard and the DB choke point; evaluator access is forbidden,
 * and invisible jobs redirect without revealing existence. Private text never
 * appears in candidate search or the public JSON-LD projection.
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

/** Invite + accept + sign in one staff member; returns their cookie. */
async function staffSession(role: "member" | "evaluator" = "member"): Promise<{ cookie: string }> {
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
  return { cookie: cookieOf(signedIn.headers) };
}

async function candidateCookie(): Promise<string> {
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email: `cand-${randomUUID()}@example.com`,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return cookieOf(result.headers);
}

type AnyLoader = (args: never) => Promise<unknown>;

async function runRoute(
  fn: AnyLoader,
  url: string,
  jobId: string | undefined,
  cookie: string,
): Promise<unknown> {
  const request = new Request(url, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = jobId === undefined ? {} : { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await fn({ request, params, context } as never);
    return new Response(null);
  });
  return result;
}

const runLoader = (jobId: string, cookie: string) =>
  runRoute(loader as AnyLoader, `http://localhost/jobs/${jobId}/tell`, jobId, cookie) as Promise<{
    title: string;
    brief: Record<string, string | null> | null;
    version: number;
    orgGuidance: string | null;
    closed: boolean;
  }>;

type DraftView = { text: string; count: number; from: string; to: string } | null;

const runDraftLoader = (jobId: string, cookie: string, search = "?draft=1") =>
  runRoute(
    loader as AnyLoader,
    `http://localhost/jobs/${jobId}/tell${search}`,
    jobId,
    cookie,
  ) as Promise<{ draft: DraftView }>;

async function runAction(
  jobId: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/jobs/${jobId}/tell`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, params, context } as unknown as Parameters<typeof action>[0]);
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

const POSTING: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE",
  description: "Keep the service reliable",
  hiringOrganization: { name: "Hiring Company" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 11_000_000, unit: "YEAR" },
});

const seedJob = async () => (await createPosting({ organizationId }, POSTING)).jobId;

const SRE_VOCAB_URI = "http://data.europa.eu/esco/occupation/test-tell-sre";

describe("viewer-localized occupation in the summary rail", () => {
  it("uses the Japanese catalog label for staff even with stored name sre", async () => {
    await upsertOccupationVocabulary(t.db, {
      entries: [
        {
          escoUri: SRE_VOCAB_URI,
          names: {
            en: "site reliability engineer",
            ja: "サイト信頼性エンジニア",
            zhHans: "网站可靠性工程师",
            zhHant: "網站可靠性工程師",
          },
        },
      ],
    });
    const [sre] = await t.db
      .select({ id: occupations.id })
      .from(occupations)
      .where(eq(occupations.escoUri, SRE_VOCAB_URI));
    if (sre === undefined) throw new Error("the seeded occupation is missing");
    const { cookie } = await staffSession();
    const { jobId } = await createPosting(
      { organizationId },
      { ...POSTING, occupations: [{ id: sre.id, name: "sre" }] },
    );
    const loaded = (await runLoader(jobId, `${cookie}; mw_locale=ja`)) as unknown as {
      posting: { occupations?: Array<{ id: string; name: string }> };
    };
    expect(loaded.posting.occupations).toEqual([{ id: sre.id, name: "サイト信頼性エンジニア" }]);
  });
});

describe("/jobs/:jobId/tell save round-trip", () => {
  it("saves raw form strings through the contract (trim, empty→null), prefills on the next load", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();

    const before = await runLoader(jobId, cookie);
    expect(before.title).toBe("SRE");
    expect(before.brief).toBeNull();
    expect(before.closed).toBe(false);

    const result = await runAction(jobId, cookie, {
      expectedVersion: "0",
      meetCriteria:
        "  Experience running distributed systems. Can describe incident response in their own words.  ",
      declineCriteria: "",
      salaryLatitude: "We can offer up to 9,500,000 yen",
      talkingPoints: "   ",
    });
    expect(result).toEqual({ ok: true, version: 1 });

    // The contract owns trim and empty→null (jobBriefInputSchema) — the
    // surface passes raw strings.
    const brief = await getJobBrief(getDb(), { organizationId }, jobId);
    expect(brief).toEqual({
      meetCriteria:
        "Experience running distributed systems. Can describe incident response in their own words.",
      declineCriteria: null,
      salaryLatitude: "We can offer up to 9,500,000 yen",
      talkingPoints: null,
    });

    const after = await runLoader(jobId, cookie);
    expect(after.brief).toEqual(brief);
  });
});

describe("saving with the initial version", () => {
  const FIELDS = {
    meetCriteria: "Can describe incident response in their own words",
    declineCriteria: "",
    salaryLatitude: "We can offer up to 9,500,000 yen",
    talkingPoints: "",
  };
  const snapshotCount = async (jobId: string): Promise<number> =>
    (await t.db.select().from(jobBriefVersions).where(eq(jobBriefVersions.jobId, jobId))).length;

  it("returns the version, accepts current saves and rejects stale ones with 409 and no writes", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();
    expect((await runLoader(jobId, cookie)).version).toBe(0);

    // The answer names the version the save left — the next save from this tab claims it.
    expect(await runAction(jobId, cookie, { expectedVersion: "0", ...FIELDS })).toEqual({
      ok: true,
      version: 1,
    });
    const saved = await getJobBriefRecord(getDb(), { organizationId }, jobId);
    expect(saved?.version).toBe(1);
    expect((await runLoader(jobId, cookie)).version).toBe(1);

    // A second tab that opened before that save still carries 0.
    const stale = await runAction(jobId, cookie, {
      expectedVersion: "0",
      ...FIELDS,
      salaryLatitude: "Salary range from a stale tab",
    });
    expect(statusOf(stale)).toBe(409);
    // jobs:tell.conflict.
    expect(dataOf(stale)).toEqual({
      error: "This job's brief was changed somewhere else. Reload the page and try again.",
    });
    expect(await getJobBriefRecord(getDb(), { organizationId }, jobId)).toEqual(saved);
    expect(await snapshotCount(jobId)).toBe(1);

    // One tab saving twice in a row: the second claims the version the first answered.
    expect(
      await runAction(jobId, cookie, {
        expectedVersion: "1",
        ...FIELDS,
        talkingPoints: "Continue",
      }),
    ).toEqual({ ok: true, version: 2 });
    expect((await getJobBriefRecord(getDb(), { organizationId }, jobId))?.version).toBe(2);
  });

  it("rejects missing or noninteger expectedVersion with 400 without writing", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();
    const malformed: Array<Record<string, string>> = [
      FIELDS,
      { expectedVersion: "abc", ...FIELDS },
      { expectedVersion: "-1", ...FIELDS },
      { expectedVersion: "1.5", ...FIELDS },
      { expectedVersion: "", ...FIELDS },
    ];
    for (const fields of malformed) {
      const refused = await runAction(jobId, cookie, fields);
      expect(statusOf(refused)).toBe(400);
      // common:error.invalidSubmission — the English catalog value.
      expect(dataOf(refused)).toEqual({ error: "There is a problem with your submission." });
    }
    expect(await getJobBriefRecord(getDb(), { organizationId }, jobId)).toBeNull();
  });

  it("prioritizes closed-job 409 over a stale version conflict", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();
    await saveJobBrief(
      getDb(),
      { organizationId },
      { jobId, brief: { meetCriteria: "Previous text" } },
    );
    await transitionRequisition(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId, to: "closed" },
    );
    const refused = await runAction(jobId, cookie, { expectedVersion: "0", ...FIELDS });
    expect(statusOf(refused)).toBe(409);
    expect(dataOf(refused)).toEqual({ error: "You cannot write notes for a closed job." });
    expect((await getJobBriefRecord(getDb(), { organizationId }, jobId))?.version).toBe(1);
  });
});

describe("closed jobs", () => {
  it("closed seat: the loader pre-guard flips (fields never render); open and implicit seats stay writable", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();

    // Implicit seat (no requisition row) = open (ADR-0089).
    expect((await runLoader(jobId, cookie)).closed).toBe(false);

    await transitionRequisition(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId, to: "closed" },
    );
    expect((await runLoader(jobId, cookie)).closed).toBe(true);

    // filled closes the surface too.
    const filledJobId = await seedJob();
    await transitionRequisition(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId: filledJobId, to: "filled" },
    );
    expect((await runLoader(filledJobId, cookie)).closed).toBe(true);
  });

  it("the loader-passed race: the seat closes before the save — the choke's job_closed maps to 409 + the closed copy, zero write", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();

    // The seat closes between the loader (form rendered) and the save.
    await transitionRequisition(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId, to: "closed" },
    );
    const refused = await runAction(jobId, cookie, {
      expectedVersion: "0",
      meetCriteria: "Should not save",
      declineCriteria: "",
      salaryLatitude: "",
      talkingPoints: "",
    });
    expect(statusOf(refused)).toBe(409);
    expect(dataOf(refused)).toEqual({ error: "You cannot write notes for a closed job." });
    expect(await getJobBrief(getDb(), { organizationId }, jobId)).toBeNull();
  });

  it("loads jobs unpublished after hiring as closed", async () => {
    const { cookie } = await staffSession();
    const jobId = await derivedFilledJob(organizationId);
    expect((await runLoader(jobId, cookie)).closed).toBe(true);
  });
});

describe("legal wording checks on save", () => {
  const prohibitedFields = {
    meetCriteria: "Can discuss design decisions",
    declineCriteria: "35歳以下は見送る",
    salaryLatitude: "",
    talkingPoints: "",
  };

  it("reports prohibited wording and field label in a 400 banner without writing", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();

    const result = await runAction(jobId, cookie, { expectedVersion: "0", ...prohibitedFields });
    expect(statusOf(result)).toBe(400);
    const error = (dataOf(result) as { error: string }).error;
    // fixed template + the writer's own flagged expression.
    expect(error).toBe(
      "This cannot be saved because it contains criteria that must not be used: decline criteria: “35歳以下”. Rephrase in terms of the applicant's own aptitude, ability, experience, and working conditions.",
    );
    await expect(getJobBrief(getDb(), { organizationId }, jobId)).resolves.toBeNull();
  });

  it("lists violations in canonical field order and permits saving after corrections", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();

    const result = await runAction(jobId, cookie, {
      expectedVersion: "0",
      meetCriteria: "国籍不問",
      declineCriteria: "休職歴があれば見送り",
      salaryLatitude: "",
      talkingPoints: "",
    });
    expect(statusOf(result)).toBe(400);
    const error = (dataOf(result) as { error: string }).error;
    // Only the prohibited noun appears in the error, even when the writer
    // explicitly waives the nationality requirement.
    expect(error).toContain("meeting bar: “国籍”");
    expect(error).toContain("decline criteria: “休職歴”");
    expect(error.indexOf("meeting bar")).toBeLessThan(error.indexOf("decline criteria"));

    // The rewrite escape: restate the business requirement itself and save.
    const rewritten = await runAction(jobId, cookie, {
      expectedVersion: "0",
      meetCriteria: "Holds a work visa. Can describe incident response in their own words",
      declineCriteria: "Decline candidates with less than three years of implementation experience",
      salaryLatitude: "",
      talkingPoints: "",
    });
    expect(rewritten).toEqual({ ok: true, version: 1 });
    await expect(getJobBrief(getDb(), { organizationId }, jobId)).resolves.toMatchObject({
      declineCriteria: "Decline candidates with less than three years of implementation experience",
    });
  });
});

describe("evaluator and invisible-job gates", () => {
  it("returns a typed 403 for evaluator loader and action access", async () => {
    const { cookie } = await staffSession("evaluator");
    const jobId = await seedJob();

    const thrownLoader = await thrownBy(() => runLoader(jobId, cookie));
    expect(statusOf(thrownLoader)).toBe(403);

    const thrownAction = await thrownBy(() =>
      runAction(jobId, cookie, {
        expectedVersion: "0",
        meetCriteria: "x",
        declineCriteria: "",
        salaryLatitude: "",
        talkingPoints: "",
      }),
    );
    expect(statusOf(thrownAction)).toBe(403);
  });

  it("invisible jobs (cross-organization, garbage id) redirect the loader to /jobs — no existence oracle", async () => {
    const { cookie } = await staffSession();
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Different organization" }).returning(),
    ).id;
    const foreignJobId = (await createPosting({ organizationId: otherOrganizationId }, POSTING))
      .jobId;

    for (const jobId of [foreignJobId, randomUUID(), "not-a-uuid"]) {
      const thrown = await thrownBy(() => runLoader(jobId, cookie));
      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(302);
      expect((thrown as Response).headers.get("location")).toBe("/jobs");
    }

    // The action's mirror: the choke's job_not_found maps to the generic 400.
    const refused = await runAction(foreignJobId, cookie, {
      expectedVersion: "0",
      meetCriteria: "x",
      declineCriteria: "",
      salaryLatitude: "",
      talkingPoints: "",
    });
    expect(statusOf(refused)).toBe(400);
    expect(
      await getJobBrief(getDb(), { organizationId: otherOrganizationId }, foreignJobId),
    ).toBeNull();
  });

  it("an over-ceiling field (contract reject) maps to a 400 form error — never a raw ZodError 500, zero write", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();

    // JOB_BRIEF_FIELD_MAX = 10,000 (packages/schema/src/job-brief.ts) — a
    // pasted-in document overshoots the engineering ceiling.
    const refused = await runAction(jobId, cookie, {
      expectedVersion: "0",
      meetCriteria: "a".repeat(10_001),
      declineCriteria: "",
      salaryLatitude: "",
      talkingPoints: "",
    });
    expect(statusOf(refused)).toBe(400);
    // common:error.invalidSubmission — the English catalog value (fallback terminal).
    expect(dataOf(refused)).toEqual({ error: "There is a problem with your submission." });
    expect(await getJobBrief(getDb(), { organizationId }, jobId)).toBeNull();
  });
});

describe("keeps private briefs out of candidate responses", () => {
  const SENTINEL = {
    meetCriteria: "TEST-SENTINEL-MEET-9f1c",
    declineCriteria: "TEST-SENTINEL-DECLINE-9f1c",
    salaryLatitude: "TEST-SENTINEL-SALARY-9f1c",
    talkingPoints: "TEST-SENTINEL-TALK-9f1c",
  };

  const expectNoSentinel = (serialized: string) => {
    for (const value of Object.values(SENTINEL)) {
      expect(serialized).not.toContain(value);
    }
    expect(serialized).not.toContain("SENTINEL");
  };

  it("a sentinel-loaded brief never serializes into /search, /search/:jobId, or the jsonld projection", async () => {
    const { cookie: staffCookie } = await staffSession();
    const jobId = await seedJob();
    // Published posting (direct stamp — test-only, the db-int posture).
    await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, jobId));
    await saveJobBrief(getDb(), { organizationId }, { jobId, brief: SENTINEL });

    const candCookie = await candidateCookie();

    // /search (browse mode): the published job IS in the response…
    const search = await runRoute(
      searchLoader as AnyLoader,
      "http://localhost/search",
      undefined,
      candCookie,
    );
    const searchSerialized = JSON.stringify(search);
    expect(searchSerialized).toContain("SRE");
    // …and the brief is in none of it.
    expectNoSentinel(searchSerialized);

    // /search/:jobId (the full read-only posting view).
    const detail = await runRoute(
      searchJobLoader as AnyLoader,
      `http://localhost/search/${jobId}`,
      jobId,
      candCookie,
    );
    const detailSerialized = JSON.stringify(detail);
    expect(detailSerialized).toContain("SRE");
    expectNoSentinel(detailSerialized);

    // /jobs/:jobId/jsonld — the public-document (schema.org) projection.
    const jsonld = (await runRoute(
      jsonldLoader as AnyLoader,
      `http://localhost/jobs/${jobId}/jsonld`,
      jobId,
      staffCookie,
    )) as Response;
    const body = await jsonld.text();
    expect(body).toContain("SRE");
    expectNoSentinel(body);
  });
});

/**
 * Rewrites require full staff and run before the whole-document save branch.
 * They never write the brief, and every tell field id is in the rewrite
 * vocabulary. The shared handler's refusals (closed vocabulary, lengths,
 * limiter, failure) are `company.integration.test.ts`'s rewrite-field tests.
 */
describe("_action=rewrite-field", () => {
  beforeEach(() => {
    rewriteTextMock.mockReset();
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue(true);
  });

  it("beautify success on every tell field id: { ok, text } and NO brief row written", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();
    rewriteTextMock.mockResolvedValue({ kind: "rewritten", text: "Revised wording" });
    for (const name of [
      "meetCriteria",
      "declineCriteria",
      "salaryLatitude",
      "talkingPoints",
    ] as const) {
      const result = await runAction(jobId, cookie, {
        _action: "rewrite-field",
        kind: "beautify",
        field: `job.tell.${name}`,
        text: "Original wording",
      });
      expect(result).toEqual({ ok: true, text: "Revised wording" });
    }
    // Rewrite persists nothing and cannot fall through to whole-document save.
    expect(await getJobBrief(getDb(), { organizationId }, jobId)).toBeNull();
  });
});

describe("brief-guide completeness checks after save", () => {
  const guideFixture = () =>
    briefGuideResultSchema.parse({
      points: JOB_BRIEF_GUIDE_POINTS.map((point) => ({
        point,
        status: point === "declineSafe" ? "attention" : "ok",
        note: `Assessment of ${point}`,
      })),
    });

  it("returns five status and note pairs and retains the save when item two needs attention", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();
    await runAction(jobId, cookie, {
      expectedVersion: "0",
      meetCriteria: "Handled monthly closing independently",
      declineCriteria: "Avoid candidates with multiple long gaps",
    });
    expect((await getJobBrief(getDb(), { organizationId }, jobId))?.meetCriteria).toBe(
      "Handled monthly closing independently",
    );

    guideRateMock.mockResolvedValue(true);
    guideMock.mockResolvedValue(guideFixture());
    const result = (await runAction(jobId, cookie, { _action: "brief-guide" })) as {
      ok?: true;
      guide?: ReturnType<typeof guideFixture>;
    };
    expect(result.ok).toBe(true);
    expect(result.guide?.points.map((entry) => entry.point)).toEqual([...JOB_BRIEF_GUIDE_POINTS]);
    expect(result.guide?.points[1]).toMatchObject({ point: "declineSafe", status: "attention" });
    // The advisory verdict wrote nothing back.
    expect((await getJobBrief(getDb(), { organizationId }, jobId))?.declineCriteria).toBe(
      "Avoid candidates with multiple long gaps",
    );
  });

  it("reports guide failure with 502 without losing the saved state", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();
    await runAction(jobId, cookie, { expectedVersion: "0", meetCriteria: "Meeting criteria" });

    guideRateMock.mockResolvedValue(true);
    guideMock.mockRejectedValue(new Error("timeout"));
    const failed = await runAction(jobId, cookie, { _action: "brief-guide" });
    expect(statusOf(failed)).toBe(502);
    expect(dataOf(failed)).toMatchObject({
      error: "The guide could not be generated. Your brief is saved as is",
    });
    expect((await getJobBrief(getDb(), { organizationId }, jobId))?.meetCriteria).toBe(
      "Meeting criteria",
    );
  });

  it("returns 429 without calling the LLM when rate limited", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJob();
    guideRateMock.mockResolvedValue(false);
    guideMock.mockClear();
    expect(statusOf(await runAction(jobId, cookie, { _action: "brief-guide" }))).toBe(429);
    expect(guideMock).not.toHaveBeenCalled();
  });
});

describe("draft card loader for draft=1", () => {
  const ASPECT = "Can you join the on-call rotation?";
  const ANSWER = "Seems difficult";
  const DRAFT_LINE = `Decline if the interview rating for “${ASPECT}” is “${ANSWER}”.`;
  const JAPANESE_DRAFT_LINE = `「${ASPECT}」への面談の評価が「${ANSWER}」の場合は見送り`;

  /** Publish the job so the record's seat path works. */
  async function publishedJob(): Promise<string> {
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);
    await publishJobPosting(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    return jobId;
  }

  async function seedDeclinedWithEvaluation(
    jobId: string,
    name: string,
    declinedAt: Date,
  ): Promise<void> {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
        .returning(),
    );
    const applied = await openCandidacyForTest(getDb(), {
      personId: person.id,
      jobId,
      occurredAt: new Date("2026-06-01T00:00:00Z"),
    });
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: applied.candidacy.id,
      to: "declined",
      occurredAt: declinedAt,
    });
    const evaluator = first(
      await t.db
        .insert(persons)
        .values({
          name: `Evaluator ${name}`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
        })
        .returning(),
    );
    const request = first(
      await t.db
        .insert(evaluationRequests)
        .values({
          organizationId,
          jobId,
          requesterPersonId: null,
          evaluatorPersonId: evaluator.id,
          origin: "interview",
        })
        .returning(),
    );
    await t.db.insert(evaluationRequestItems).values({
      organizationId,
      requestId: request.id,
      personId: person.id,
      aspectAnswers: [{ aspect: ASPECT, type: "choice", answer: ANSWER }],
      evaluatedAt: new Date("2026-06-19T00:00:00Z"),
    });
  }

  it("loads the first qualifying cluster draft or null below threshold (AC1/AC4)", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedJob();
    await seedDeclinedWithEvaluation(jobId, "Ichiro Decline", new Date("2026-06-20T00:00:00Z"));
    await seedDeclinedWithEvaluation(jobId, "Jiro Decline", new Date("2026-06-25T00:00:00Z"));

    // Two people fall below the threshold for a supported draft.
    expect((await runDraftLoader(jobId, cookie)).draft).toBeNull();

    await seedDeclinedWithEvaluation(jobId, "Saburo Decline", new Date("2026-07-02T00:00:00Z"));
    const { draft } = await runDraftLoader(jobId, cookie);
    expect(draft).toMatchObject({ text: DRAFT_LINE, count: 3 });
    const japanese = await runDraftLoader(jobId, `${cookie}; mw_locale=ja`);
    expect(japanese.draft?.text).toBe(JAPANESE_DRAFT_LINE);
    expect(draft?.from).toBe("2026-06-20T00:00:00.000Z");
    expect(draft?.to).toBe("2026-07-02T00:00:00.000Z");

    // The ordinary tell page skips calculation without ?draft=1.
    expect((await runDraftLoader(jobId, cookie, "")).draft).toBeNull();
  });

  it("omits existing text and persists applied drafts in declineCriteria (AC1)", async () => {
    const { cookie } = await staffSession();
    const jobId = await publishedJob();
    for (const [name, at] of [
      ["Ichiro Decline", "2026-06-20"],
      ["Jiro Decline", "2026-06-25"],
      ["Saburo Decline", "2026-07-02"],
    ] as const) {
      await seedDeclinedWithEvaluation(jobId, name, new Date(`${at}T00:00:00Z`));
    }
    // Save the combined client text through the existing save action to complete the round trip.
    await runAction(jobId, cookie, {
      expectedVersion: "0",
      meetCriteria: "",
      declineCriteria: `Existing condition\n${DRAFT_LINE}`,
      salaryLatitude: "",
      talkingPoints: "",
    });
    // Multipart FormData normalizes newlines to CRLF. The check looks for the exact
    // single-line draft as a substring, so newline encoding cannot affect suppression.
    const saved = (await getJobBrief(getDb(), { organizationId }, jobId))?.declineCriteria ?? "";
    expect(saved).toContain("Existing condition");
    expect(saved).toContain(DRAFT_LINE);
    // After saving, even ?draft=1 omits the card because the text already exists.
    expect((await runDraftLoader(jobId, cookie)).draft).toBeNull();
    expect((await runDraftLoader(jobId, `${cookie}; mw_locale=ja`)).draft).toBeNull();
  });
});
