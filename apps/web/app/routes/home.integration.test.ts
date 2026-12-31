import { randomUUID } from "node:crypto";
import {
  candidatePrivateConditions,
  closeDb,
  getDb,
  jobs,
  markPersonOnboarded,
  organizations,
  persons,
  saveCandidateProfile,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  jobPostingSchema,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loadReportPage } from "../report.server";
import { loadPausedOrganizations, restoreCommunityEdition } from "../testing/paused-organizations";
import { loader as homeLoader } from "./home";

/**
 * With a real database (ADR-0056), the candidate home's status row and the
 * report's market section count the same frame through the one shared
 * derivation, so the two faces show one number for one person.
 */

let t: TestDb;
let previousDbUrl: string | undefined;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function onboardedCandidate(
  mobility: "actively_looking" | "not_looking",
  sideJobDesire?: "open" | "not_open",
): Promise<{
  cookie: string;
  personId: string;
}> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password: "correct horse battery" },
  );
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  // A real frame: Tokyo, JPY 5,000,000 or more — the in-frame jobs below fit it.
  await saveCandidateProfile(getDb(), {
    personId: person.id,
    expectedVersion: 1,
    resume: {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Candidate" },
      work: [{ name: "ACME Ltd.", position: "Engineer", provenance: "provided" }],
      desiredLocations: ["JP-13"],
      desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
      mobility,
      ...(sideJobDesire === undefined ? {} : { sideJobDesire }),
    },
  });
  await markPersonOnboarded(getDb(), { personId: person.id });
  return { cookie: cookieOf(result.headers), personId: person.id };
}

const postingDoc = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Builds resilient data platforms with TypeScript.",
  hiringOrganization: { name: "matchwire" },
});

async function seedPublishedJob(
  title: string,
  jobLocation: string,
  overrides: Record<string, unknown> = {},
  ownerId: string = organizationId,
): Promise<void> {
  await t.db.insert(jobs).values({
    organizationId: ownerId,
    title,
    posting: jobPostingSchema.parse({
      ...postingDoc,
      title,
      jobLocation,
      baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" },
      ...overrides,
    }),
    publishedAt: new Date(),
  });
}

async function runHomeLoader(
  cookie: string | null,
  language = "en",
): Promise<{ view: string; metaTitle?: string; marketJobCount: number | null }> {
  const request = new Request("http://localhost/", {
    headers: { "accept-language": language, ...(cookie === null ? {} : { cookie }) },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await homeLoader({ request, context, params: {} } as unknown as Parameters<
      typeof homeLoader
    >[0]);
    return new Response(null);
  });
  return result as { view: string; metaTitle?: string; marketJobCount: number | null };
}

describe("candidate home and report market counts", () => {
  it("matches market.count.total for two eligible jobs and one outside preferences", async () => {
    const { cookie, personId } = await onboardedCandidate("actively_looking");
    await seedPublishedJob("In Frame A", "JP-13");
    await seedPublishedJob("In Frame B", "JP-13");
    await seedPublishedJob("Out of Frame", "JP-27");

    const home = await runHomeLoader(cookie);
    const report = await loadReportPage(personId, "m1");
    expect(home.marketJobCount).toBe(2);
    expect(report.market?.count.total).toBe(2);
    expect(home.marketJobCount).toBe(report.market?.count.total);
  });

  it("both faces count a job that only a live relaxation lets in", async () => {
    const { cookie, personId } = await onboardedCandidate("actively_looking");
    await seedPublishedJob("In Frame", "JP-13");
    await seedPublishedJob("In Osaka, let in", "JP-27");
    await seedPublishedJob("In Fukuoka", "JP-40");
    await t.db.insert(candidatePrivateConditions).values({
      personId,
      text: "Osaka is fine too",
      position: 0,
      classification: "auto",
      enabled: true,
      rule: { kind: "relax_location", accept: ["JP-27"], scope: [] },
    });

    const home = await runHomeLoader(cookie);
    const report = await loadReportPage(personId, "m1");
    expect(home.marketJobCount).toBe(2);
    expect(report.market?.count.total).toBe(2);
  });

  it("AC3b: matches report counts using only jobs allowing side work for side-job-only candidates", async () => {
    const { cookie, personId } = await onboardedCandidate("not_looking", "open");
    await seedPublishedJob("In Frame A", "JP-13");
    await seedPublishedJob("In Frame, side job welcome", "JP-13", {
      sideJobAcceptance: { available: true },
    });

    const home = await runHomeLoader(cookie);
    const report = await loadReportPage(personId, "m1");
    expect(home.marketJobCount).toBe(1);
    expect(report.market?.count.total).toBe(1);
    expect(home.marketJobCount).toBe(report.market?.count.total);
  });

  it("AC3b: skips home counts without either interest while preserving market totals", async () => {
    for (const sideJobDesire of [undefined, "not_open" as const]) {
      await truncateAll(t.db);
      organizationId = first(
        await t.db.insert(organizations).values({ name: "organization A" }).returning(),
      ).id;
      const { cookie, personId } = await onboardedCandidate("not_looking", sideJobDesire);
      await seedPublishedJob("In Frame A", "JP-13");

      const home = await runHomeLoader(cookie);
      const report = await loadReportPage(personId, "m1");
      expect(home.marketJobCount).toBeNull();
      expect(report.market?.count.total).toBe(1);
    }
  });
});

describe("candidate home and report market counts with a paused organization", () => {
  afterEach(restoreCommunityEdition);

  it("both faces leave out the job of an organization that does not accept new relationships", async () => {
    const { cookie, personId } = await onboardedCandidate("actively_looking");
    const pausedId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    await seedPublishedJob("In Frame", "JP-13");
    await seedPublishedJob("In Frame, paused", "JP-13", {}, pausedId);
    await loadPausedOrganizations((id) => id === pausedId);

    const home = await runHomeLoader(cookie);
    const report = await loadReportPage(personId, "m1");
    expect(home.marketJobCount).toBe(1);
    expect(report.market?.count.total).toBe(1);
  });
});

describe("root loader title", () => {
  it("loads a localized candidate home title but no anonymous landing title", async () => {
    const { cookie } = await onboardedCandidate("actively_looking");

    expect(await runHomeLoader(cookie, "ja")).toMatchObject({
      view: "candidate",
      metaTitle: "ホーム — matchwire",
    });
    expect(await runHomeLoader(cookie, "en")).toMatchObject({
      view: "candidate",
      metaTitle: "Home — matchwire",
    });
    const landing = await runHomeLoader(null, "en");
    expect(landing).toMatchObject({ view: "landing" });
    expect(landing).not.toHaveProperty("metaTitle");
  });
});
