import { randomUUID } from "node:crypto";
import { closeDb, createJobPosting, jobs, organizations } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  JOB_POSTING_VERSION,
  type JobFrame,
  jobFrameCountSchema,
  type JobPosting,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { action, loader } from "./api-job-frame-count";

/**
 * With a real database (ADR-0056), the candidate-only frame-count endpoint
 * returns typed authentication and validation refusals. Valid frames use the
 * single aggregation choke point and return the shared response contract;
 * changing the frame changes the count immediately.
 */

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
    await t.db.insert(organizations).values({ name: "Hiring Company" }).returning(),
  ).id;
});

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

const posting = (overrides: Partial<JobPosting> = {}): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  ...overrides,
});

/** Seeds a PUBLISHED posting (direct stamp — test-only, the db-int posture). */
async function seedPublished(overrides: Partial<JobPosting>): Promise<void> {
  const created = await createJobPosting(t.db, { organizationId }, { posting: posting(overrides) });
  await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, created.jobId));
}

const emptyFrame: JobFrame = {
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
};

function postArgs(body: unknown, cookie?: string) {
  return {
    request: new Request("http://localhost/api/job-frame-count", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as Parameters<typeof action>[0];
}

async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (thrown) {
    return thrown;
  }
  throw new Error("expected the action to throw");
}

function statusOf(thrown: unknown): number | undefined {
  return (thrown as { init?: { status?: number } }).init?.status;
}

function errorOf(thrown: unknown): unknown {
  return (thrown as { data?: unknown }).data;
}

describe("/api/job-frame-count", () => {
  it("unauthenticated POST → typed 401 (candidate realm only — no count leaks)", async () => {
    const thrown = await thrownBy(action(postArgs(emptyFrame)));
    expect(statusOf(thrown)).toBe(401);
    expect(errorOf(thrown)).toEqual({ error: "unauthorized" });
  });

  it("malformed body → typed 400 invalid_frame, never a 500 (non-JSON and schema-invalid alike)", async () => {
    const cookie = await candidateCookie();
    const notJson = await thrownBy(action(postArgs("{not json", cookie)));
    expect(statusOf(notJson)).toBe(400);
    expect(errorOf(notJson)).toEqual({ error: "invalid_frame" });

    const badFrame = await thrownBy(
      action(postArgs({ ...emptyFrame, occupations: ["not a url"] }, cookie)),
    );
    expect(statusOf(badFrame)).toBe(400);
    expect(errorOf(badFrame)).toEqual({ error: "invalid_frame" });

    // The employment arm is a frame axis: the old four-key body is not a frame (strict, no third state).
    const { employmentTypes: _omitted, ...fourKeys } = emptyFrame;
    const missingArm = await thrownBy(action(postArgs(fourKeys, cookie)));
    expect(statusOf(missingArm)).toBe(400);
    expect(errorOf(missingArm)).toEqual({ error: "invalid_frame" });
  });

  it("a valid frame → 200 JSON satisfying jobFrameCountSchema; a changed frame answers a different count immediately", async () => {
    const cookie = await candidateCookie();
    await seedPublished({
      jobLocation: "JP-13",
      baseSalary: { currency: "JPY", max: 8_000_000, unit: "YEAR" },
    });
    await seedPublished({
      jobLocation: "JP-13",
      baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" },
    });

    const unconditioned = await action(postArgs(emptyFrame, cookie));
    expect(jobFrameCountSchema.parse(unconditioned)).toEqual({
      total: 2,
      byCurrency: [{ currency: "JPY", count: 2, applied: "no_row", bandSatisfied: 0 }],
      newLast7Days: 2,
    });

    // The edited frame (a JPY lower bound appears) answers differently at once.
    const tightened = await action(
      postArgs(
        {
          ...emptyFrame,
          salaryRows: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
        },
        cookie,
      ),
    );
    expect(jobFrameCountSchema.parse(tightened)).toEqual({
      total: 1,
      byCurrency: [{ currency: "JPY", count: 1, applied: "matched", bandSatisfied: 1 }],
      newLast7Days: 1,
    });
  });

  it("GET is a machine-readable 405 (POST-only resource route)", async () => {
    const response = await loader();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });
});
