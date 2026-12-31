import { randomUUID } from "node:crypto";
import {
  closeDb,
  createJobPosting,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  publishJobPosting,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION, type JobPosting } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { action, loader } from "./api-job-skills";

/** Fully-specified posting — every statutory publish item met (the db suite's fixture). */
const publishable = (overrides: Partial<JobPosting> = {}): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months with unchanged terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
  ...overrides,
});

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
  // Vocabulary seed through the choke: "Go" listed by two published postings,
  // "Golang" by one, "Terraform" only by a draft.
  await publish({ skills: ["Go", "Golang"] });
  await publish({ skills: ["Go"] });
  await createJobPosting(
    getDb(),
    { organizationId },
    { posting: publishable({ skills: ["Terraform"] }) },
  );
});

async function publish(posting: Partial<JobPosting>): Promise<void> {
  const { jobId } = await createJobPosting(
    getDb(),
    { organizationId },
    { posting: publishable(posting) },
  );
  await publishJobPosting(
    getDb(),
    { organizationId },
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateCookie(): Promise<string> {
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email: `cand-${randomUUID()}@example.com`,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return cookieOf(result.headers);
}

async function staffCookie(): Promise<string> {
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
  return cookieOf(signedIn.headers);
}

function argsFor(url: string, cookie?: string) {
  return {
    request: new Request(url, cookie === undefined ? undefined : { headers: { cookie } }),
    params: {},
    context: {},
  } as Parameters<typeof loader>[0];
}

async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (thrown) {
    return thrown;
  }
  throw new Error("expected the loader to throw");
}

type LoaderData = { hits: Array<{ display: string }> };

describe("/api/job-skills", () => {
  it("AC10: unauthenticated → 401 (no vocabulary for the anonymous)", async () => {
    const thrown = await thrownBy(loader(argsFor("http://localhost/api/job-skills?q=go")));
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(401);
  });

  it("AC4: candidate session: spellings only, most-listed first, no job_count key", async () => {
    const cookie = await candidateCookie();
    const result = (await loader(
      argsFor("http://localhost/api/job-skills?q=go", cookie),
    )) as LoaderData;
    expect(result.hits).toEqual([{ display: "Go" }, { display: "Golang" }]);
    for (const hit of result.hits) expect(Object.keys(hit)).toEqual(["display"]);
  });

  it("AC10: staff session: the same endpoint serves the employer realm too", async () => {
    const cookie = await staffCookie();
    const result = (await loader(
      argsFor("http://localhost/api/job-skills?q=go", cookie),
    )) as LoaderData;
    expect(result.hits).toEqual([{ display: "Go" }, { display: "Golang" }]);
  });

  it("AC10: empty / whitespace-only q → { hits: [] } (choke-point short-circuit)", async () => {
    const cookie = await candidateCookie();
    expect(await loader(argsFor("http://localhost/api/job-skills", cookie))).toEqual({ hits: [] });
    expect(await loader(argsFor("http://localhost/api/job-skills?q=%20%20", cookie))).toEqual({
      hits: [],
    });
  });

  it("AC10: q over the SHORT ceiling (256) → machine-readable 400", async () => {
    const cookie = await candidateCookie();
    const q = "a".repeat(257);
    const thrown = await thrownBy(
      loader(argsFor(`http://localhost/api/job-skills?q=${q}`, cookie)),
    );
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(400);
  });

  it("AC10: limit clamps to 1..20 and non-numeric falls back to the default", async () => {
    const cookie = await candidateCookie();
    const one = (await loader(
      argsFor("http://localhost/api/job-skills?q=go&limit=1", cookie),
    )) as LoaderData;
    expect(one.hits).toEqual([{ display: "Go" }]);
    const zero = (await loader(
      argsFor("http://localhost/api/job-skills?q=go&limit=0", cookie),
    )) as LoaderData;
    expect(zero.hits).toHaveLength(1);
    const invalid = (await loader(
      argsFor("http://localhost/api/job-skills?q=go&limit=abc", cookie),
    )) as LoaderData;
    expect(invalid.hits).toHaveLength(2);
  });

  it("the default limit is 10 — absent or non-numeric `limit` slices 14 hits to 10, `limit=20` returns all 14", async () => {
    await publish({
      skills: Array.from({ length: 12 }, (_, index) => `Go${String(index + 1).padStart(2, "0")}`),
    });
    const cookie = await candidateCookie();
    const all = (await loader(
      argsFor("http://localhost/api/job-skills?q=go&limit=20", cookie),
    )) as LoaderData;
    expect(all.hits).toHaveLength(14);
    const absent = (await loader(
      argsFor("http://localhost/api/job-skills?q=go", cookie),
    )) as LoaderData;
    expect(absent.hits).toHaveLength(10);
    const invalid = (await loader(
      argsFor("http://localhost/api/job-skills?q=go&limit=abc", cookie),
    )) as LoaderData;
    expect(invalid.hits).toHaveLength(10);
  });

  it("AC10: POST → machine-readable 405 with Allow: GET", async () => {
    const response = await action();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });
});
