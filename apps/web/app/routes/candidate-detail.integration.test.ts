import { recordProfileReturns } from "../testing/anonymous-profiles";
import { anonymousProfileResponse } from "../anonymous-profile-return.server";
import { randomUUID } from "node:crypto";
import {
  adoptOrgBriefDefaults,
  agreements,
  answerProposal,
  candidateEvaluations,
  closeDb,
  createStaffInvitation,
  declineMaterialRequest,
  evaluationRequestItems,
  evaluationRequests,
  getDb,
  interests,
  jobConditions,
  jobs,
  matchCards,
  matchDeclines,
  materialRequests,
  notificationDeliveries,
  organizations,
  persons,
  profileImportSources,
  recordInterest,
  registerMatchDeclineCore,
  removeOrgMember,
  withTransaction,
  setMaterialDisclosurePolicy,
  staffRecordViewer,
  threads,
  transitionCandidacy,
  saveEvaluationRequestItem,
  verificationAnnotations,
  saveJobBrief,
  saveJobBriefOrgOverride,
  saveJobPeople,
  saveOrgBriefDefaults,
  setJobAssigneeOnly,
  occupations,
  talentPoolMembers,
  talentPools,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import {
  createTestDb,
  recordSelectionCommits,
  first,
  seedEngineExposure,
  surfaceForTest,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  reachMutualForTest,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  candidateProfileSchema,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { onTestFinished, afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loadJobConditionRowViews } from "../job-conditions.server";
import { action, loader } from "./candidate-detail";
import { action as poolAction } from "./pool-detail";
import { loader as optionsLoader } from "./candidate-proposal-options";

/**
 * With a real database (ADR-0056), the room loader marks the viewer's own
 * card and current organization members independently, gates the preferences
 * bundle on openToWork OVER THE WIRE (EE18), and concretizes the `?job=`
 * context only for the organization's published postings — every other id degrades
 * to the same contextless state (no existence oracle). The real i18next
 * middleware supplies the same route context as production.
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

/** Invite + accept + sign in one staff member; returns their cookie and personId. */
async function staffSession(
  role: "admin" | "member" | "evaluator" = "member",
): Promise<{ cookie: string; personId: string }> {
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
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

/** Run the loader exactly as the router would: real i18next middleware first. */
async function runLoader(personId: string, cookie: string, search = ""): Promise<unknown> {
  const request = new Request(`http://localhost/candidates/${personId}${search}`, {
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  const params = { personId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    const response = await anonymousProfileResponse({ request, context }, async () => {
      result = await loader({ request, params, context } as unknown as Parameters<
        typeof loader
      >[0]);
      return Response.json(result);
    });
    await response.text();
    return response;
  });
  return result;
}

/** Run the action as the router would; a thrown redirect Response is returned. */
async function runAction(
  personId: string,
  cookie: string,
  body: Record<string, string | readonly string[]>,
  search = "",
  gpc = false,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === "string") form.set(key, value);
    else for (const entry of value) form.append(key, entry);
  }
  const request = new Request(`http://localhost/candidates/${personId}${search}`, {
    method: "POST",
    headers: { cookie, "accept-language": "en", ...(gpc && { "Sec-GPC": "1" }) },
    body: form,
  });
  const context = new RouterContextProvider();
  const params = { personId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    try {
      result = await action({
        request,
        params,
        context,
      } as unknown as Parameters<typeof action>[0]);
    } catch (thrown) {
      result = thrown;
    }
    return new Response(null);
  });
  return result;
}

function viewOf(result: unknown): unknown {
  return (result as { view: unknown }).view;
}

/** The `data()` payload's status, when the action returned a form error. */
function statusOf(result: unknown): number | undefined {
  return typeof result === "object" && result !== null && "init" in result
    ? (result as { init: { status?: number } | null }).init?.status
    : undefined;
}

function errorOf(result: unknown): unknown {
  return (result as { data: { error?: unknown } }).data.error;
}

describe("returns 404 with view:null instead of throwing", () => {
  it("returns identical 404 results for unknown and malformed personId without triggering ErrorBoundary", async () => {
    const { cookie } = await staffSession();
    for (const personId of [randomUUID(), "not-a-uuid"]) {
      const result = (await runLoader(personId, cookie)) as {
        init: { status?: number } | null;
        data: { view: unknown; metaTitle: string };
      };
      expect(result.init?.status, personId).toBe(404);
      expect(result.data.view, personId).toBeNull();
      expect(result.data.metaTitle, personId).not.toBe("");
    }
  });
});

describe("/candidates/:personId loader flags", () => {
  it("announces rooms reached by a match or by interest before and after a match", async () => {
    const { cookie } = await staffSession();
    const calls = await recordProfileReturns();
    const jobId = await seedJob(true);
    const ids: string[] = [];
    for (const origin of ["matched", "direct", "both"]) {
      const personId = await seedUnsurfacedCandidate(true);
      if (origin !== "direct") await seedStandingCard(personId, jobId);
      if (origin !== "matched") {
        const { subjectToken } = first(
          await t.db.select().from(persons).where(eq(persons.id, personId)),
        );
        await recordInterest(
          getDb(),
          { organizationId },
          {
            actorToken: subjectToken,
            direction: "person_to_job",
            kind: "interested",
            personToken: subjectToken,
            jobId,
          },
        );
      }
      await runLoader(personId, cookie, `?job=${jobId}`);
      ids.push(personId);
    }
    expect(calls).toEqual(
      ids.map((personId) => ({
        channel: "web",
        surface: "candidate-detail",
        organizationId,
        personId,
        occurredAt: expect.any(String),
      })),
    );
    const paused = await recordProfileReturns(true);
    expect(viewOf(await runLoader(ids[0] as string, cookie))).toMatchObject({ kind: "paused" });
    expect(paused).toEqual([]);
  });
  it("an org member's OWN page: isSelf true (the proposal card hidden) and isStaff true (badge shown)", async () => {
    const { cookie, personId } = await staffSession();
    const calls = await recordProfileReturns();
    await t.db
      .update(persons)
      .set({
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: {},
          skills: [{ name: "TypeScript", provenance: "provided" }],
        },
      })
      .where(eq(persons.id, personId));
    const view = viewOf(await runLoader(personId, cookie)) as { isSelf: boolean; isStaff: boolean };
    expect(view).toMatchObject({ kind: "anonymous", skills: [{ name: "TypeScript" }] });
    expect(view.isSelf).toBe(true);
    expect(calls).toEqual([]);
    expect(view.isStaff).toBe(true);
  });

  it("a plain candidate's page: isSelf false and isStaff false", async () => {
    const { cookie } = await staffSession();
    const candidate = first(
      await t.db
        .insert(persons)
        .values({
          name: "Candidate",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Candidate" } },
        })
        .returning(),
    );
    const calls = await recordProfileReturns();
    await surfaceForTest(t.db, { organizationId, personId: candidate.id });
    const view = viewOf(await runLoader(candidate.id, cookie)) as {
      isSelf: boolean;
      isStaff: boolean;
    };
    expect(view.isSelf).toBe(false);
    expect(view.isStaff).toBe(false);
    expect(calls).toEqual([]);
  });
});

/**
 * Seed one candidate with desired conditions, openToWork per argument, whom
 * one of the organization's jobs drew: the room opens only for a candidate
 * who surfaced to the organization.
 */
async function seedCandidate(openToWork: boolean): Promise<string> {
  const personId = await seedUnsurfacedCandidate(openToWork);
  await surfaceForTest(t.db, { organizationId, personId });
  return personId;
}

/** The same candidate, whom none of the organization's jobs drew. */
async function seedUnsurfacedCandidate(openToWork: boolean): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: openToWork ? "Public Candidate" : "Private Candidate",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: openToWork ? "Public Candidate" : "Private Candidate" },
          // Structured material and a desired location. With the public
          // person's intention, the engine's eligibility predicate admits
          // them, so the employer may propose (the picker's `proposable`).
          skills: [{ name: "TypeScript", provenance: "provided" }],
          // Work experience satisfies the readiness check.
          work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
          openToWork,
          ...(openToWork ? { mobility: "actively_looking" } : {}),
          desiredLocations: ["JP-13"],
          desiredSalaries: [{ currency: "JPY", min: 9_000_000, max: 12_000_000, unit: "YEAR" }],
          desiredOfficeFrequency: { min: "office_1_2_days", max: "office_3_4_days" },
        },
      })
      .returning(),
  ).id;
}

/** Form the pair for the interested verb (ADR-0143): one engine-exposure stamp. */
async function seedFormedPair(personId: string, jobId: string): Promise<void> {
  const [person] = await t.db
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, personId));
  if (person === undefined) throw new Error("seedFormedPair: person missing");
  await seedEngineExposure(t.db, { organizationId }, { personToken: person.subjectToken, jobId });
}

async function seedStandingCard(personId: string, jobId: string): Promise<void> {
  await seedFormedPair(personId, jobId);
  await t.db.insert(matchCards).values({ personId, jobId, organizationId, round: 1, position: 0 });
}

/** Seed one posting for this organization; published per argument. */
async function seedJob(
  published: boolean,
  forOrg = organizationId,
  title = "SRE Lead",
): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: forOrg,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Reliability design.",
          hiringOrganization: { name: "Hiring Company" },
          jobLocation: "JP-13",
          remote: "hybrid",
          baseSalary: { currency: "JPY", unit: "YEAR", min: 8_000_000, max: 11_000_000 },
        },
        ...(published ? { publishedAt: new Date() } : {}),
      })
      .returning(),
  ).id;
}

describe("openToWork prevents preferences from reaching the client (EE18)", () => {
  it("omits intent and preferences from loader results outside openToWork", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(false);
    const view = viewOf(await runLoader(personId, cookie)) as Record<string, unknown>;
    expect(view.intent).toBeUndefined();
    expect(view.preferences).toBeUndefined();
    // The declared values must not travel under ANY key.
    const wire = JSON.stringify(view);
    expect(wire).not.toContain("JP-13");
    expect(wire).not.toContain("9000000");
  });

  it("returns preference rows by currency while openToWork", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const view = viewOf(await runLoader(personId, cookie)) as {
      preferences?: { desiredSalaryRows: unknown[]; desiredLocations?: string[] };
    };
    expect(view.preferences).toBeDefined();
    expect(view.preferences?.desiredLocations).toEqual(["JP-13"]);
    expect(view.preferences?.desiredSalaryRows).toEqual([
      { currency: "JPY", min: 9_000_000, max: 12_000_000, unit: "YEAR" },
    ]);
  });
});

const SRE_VOCAB_URI = "http://data.europa.eu/esco/occupation/test-room-sre";

describe("occupation display names in the viewer's language (D-119)", () => {
  it("shows simplified Chinese candidate and job occupations to zh-Hans staff and retains saved names for unknown ids", async () => {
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
    const ghost = "00000000-0000-4000-8000-00000000ffff";
    const { cookie } = await staffSession();
    const personId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Public Candidate",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Public Candidate" },
            skills: [{ name: "TypeScript", provenance: "provided" }],
            work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
            openToWork: true,
            mobility: "actively_looking",
            desiredLocations: ["JP-13"],
            desiredOccupations: [
              { id: sre.id, name: "sre" },
              { id: ghost, name: "Unknown occupation" },
            ],
          },
        })
        .returning(),
    ).id;
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "SRE Lead",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "SRE Lead",
            description: "Reliability design.",
            hiringOrganization: { name: "Hiring Company" },
            jobLocation: "JP-13",
            occupations: [{ id: sre.id, name: "ＳＲＥ" }],
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await surfaceForTest(t.db, { organizationId, personId, jobId });
    const view = viewOf(
      await runLoader(personId, `${cookie}; mw_locale=zh-Hans`, `?job=${jobId}`),
    ) as {
      preferences?: { desiredOccupations: string[] };
      job: { conditions: { occupations: string[] } } | null;
    };
    expect(view.preferences?.desiredOccupations).toEqual([
      "网站可靠性工程师",
      "Unknown occupation",
    ]);
    expect(view.job?.conditions.occupations).toEqual(["网站可靠性工程师"]);
  });
});

describe("limits job context to published jobs in the viewer's organization with a shared fallback", () => {
  it("shares only the two current notes from the defaults the job adopted and its own edits", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    const context = { organizationId };
    const salary = { id: randomUUID(), category: "salary" as const, text: "Up to 9 million yen" };
    const talking = { id: randomUUID(), category: "talking" as const, text: "Talk about training" };
    const avoid = { id: randomUUID(), category: "avoid" as const, text: "Guaranteed promotion" };
    const authored = "Describe on-call hours\n使わない表現: handwritten example";
    await saveOrgBriefDefaults(t.db, context, { doc: { rows: [salary, talking, avoid] } });
    await saveJobBrief(t.db, context, {
      jobId,
      brief: { meetCriteria: "Experience in operations", talkingPoints: authored },
    });
    const read = async (id = jobId) => {
      const view = viewOf(await runLoader(personId, cookie, `?job=${id}`)) as {
        job: { briefNotes?: unknown };
      };
      return view.job.briefNotes;
    };
    const original = {
      version: 1,
      salaryLatitude: salary.text,
      talkingPoints: [
        { kind: "talking", text: talking.text },
        { kind: "avoid", text: avoid.text },
        { kind: "talking", text: authored },
      ],
    };
    expect(await read()).toStrictEqual(original);
    await saveOrgBriefDefaults(t.db, context, {
      doc: { rows: [{ ...salary, text: "Up to 10 million yen" }, talking, avoid] },
    });
    expect(await read()).toStrictEqual(original);
    await adoptOrgBriefDefaults(t.db, context, { jobId, toVersion: 2 });
    expect(await read()).toStrictEqual({
      ...original,
      version: 2,
      salaryLatitude: "Up to 10 million yen",
    });
    await saveJobBriefOrgOverride(t.db, context, {
      jobId,
      rowId: salary.id,
      override: { text: "Up to 11 million yen" },
    });
    await saveJobBriefOrgOverride(t.db, context, {
      jobId,
      rowId: talking.id,
      override: { suppressed: true },
    });
    await saveJobBriefOrgOverride(t.db, context, {
      jobId,
      rowId: avoid.id,
      override: { text: "Fixed promotion date\nGuaranteed raise" },
    });
    expect(await read()).toStrictEqual({
      version: 5,
      salaryLatitude: "Up to 11 million yen",
      talkingPoints: [
        { kind: "avoid", text: "Fixed promotion date\nGuaranteed raise" },
        { kind: "talking", text: authored },
      ],
    });
    expect(await read(await seedJob(true))).toBeUndefined();
  });

  it("shows a concrete comparison for a valid published job", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    const view = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      job: {
        jobId: string;
        assessment: Record<string, string>;
      } | null;
      jobOptions: unknown[];
    };
    expect(view.job).not.toBeNull();
    expect(view.job?.jobId).toBe(jobId);
    // Server-computed verdicts from the shared predicate fold.
    expect(view.job?.assessment).toEqual({
      occupation: "no_condition",
      location: "inside",
      salary: "inside",
      workstyle: "inside",
      // The fixture posting declares no employmentType — the role-reversed
      // axis reads the POSTING's silence as undeclared.
      employment: "not_declared",
    });
    // The raw profile never travels: the room returns view fields only.
    expect((view as Record<string, unknown>).profile).toBeUndefined();
  });

  it("omits preference-derived verdicts for closed candidates even with a valid job (EE18)", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(false);
    const jobId = await seedJob(true);
    const view = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      job: { assessment: unknown } | null;
    };
    expect(view.job).not.toBeNull();
    expect(view.job?.assessment).toBeNull();
    // No verdict vocabulary anywhere in the payload (the posting's own
    // conditions legitimately travel — they are the employer's job).
    const wire = JSON.stringify(view);
    for (const banned of ['"inside"', '"outside"', '"match"', '"no_row_for_currency"']) {
      expect(wire).not.toContain(banned);
    }
    // And the candidate's own declared values still never travel.
    expect(wire).not.toContain("9000000");
  });

  it("uses identical fallback for missing, malformed, unknown, private and foreign jobs", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const unpublished = await seedJob(false);
    const foreignOrg = first(
      await t.db.insert(organizations).values({ name: "Other Company" }).returning(),
    ).id;
    const crossOrg = await seedJob(true, foreignOrg);
    const published = await seedJob(true);
    const marker = "Internal budget for the support team";
    for (const [jobId, org] of [
      [published, organizationId],
      [unpublished, organizationId],
      [crossOrg, foreignOrg],
    ] as const) {
      await saveJobBrief(
        t.db,
        { organizationId: org },
        { jobId, brief: { salaryLatitude: marker } },
      );
    }
    const unknown = await runLoader(
      await seedUnsurfacedCandidate(true),
      cookie,
      `?job=${published}`,
    );
    expect(statusOf(unknown)).toBe(404);
    expect(JSON.stringify(unknown)).not.toContain(marker);
    const searches = [
      "",
      "?job=not-a-uuid",
      `?job=${randomUUID()}`,
      `?job=${unpublished}`,
      `?job=${crossOrg}`,
    ];
    for (const search of searches) {
      const view = viewOf(await runLoader(personId, cookie, search)) as {
        job: unknown;
        jobOptions: Array<{ jobId: string }>;
      };
      expect(view.job, `search=${search}`).toBeNull();
      expect(JSON.stringify(view)).not.toContain(marker);
      // The same prompt state; the selector offers only the organization's
      // published jobs with a formed pair. None of these jobs has one.
      expect(view.jobOptions, `search=${search}`).toEqual([]);
    }
  });
});

describe("loads registered conditions only for openToWork candidates", () => {
  /** Two rows on the job: a live `auto` location rule the JP-13 fixture misses, and one unsupported row. */
  async function seedConditions(jobId: string): Promise<{ autoId: string; otherId: string }> {
    const rows = await t.db
      .insert(jobConditions)
      .values([
        {
          organizationId,
          jobId,
          text: "Can work in Hokkaido",
          position: 0,
          classification: "auto",
          enabled: true,
          rule: { when: [{ field: "location", anyOf: ["JP-01"] }] },
        },
        {
          organizationId,
          jobId,
          text: "At least three years of professional Go experience",
          position: 1,
          classification: "unsupported",
          enabled: true,
          rule: null,
        },
      ])
      .returning({ id: jobConditions.id, position: jobConditions.position });
    const autoId = rows.find((row) => row.position === 0)?.id;
    const otherId = rows.find((row) => row.position === 1)?.id;
    if (autoId === undefined || otherId === undefined) throw new Error("seedConditions failed");
    return { autoId, otherId };
  }

  it("returns only id, text and state in input order without rule or classification", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    const { autoId, otherId } = await seedConditions(jobId);
    const view = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      job: { jobConditions?: unknown } | null;
    };
    expect(view.job?.jobConditions).toEqual([
      { id: autoId, text: "Can work in Hokkaido", state: "does_not_apply" },
      {
        id: otherId,
        text: "At least three years of professional Go experience",
        state: "not_automated",
      },
    ]);
    const wire = JSON.stringify(view.job);
    for (const banned of ['"rule"', '"conceptTags"', '"classification"', '"anyOf"', "JP-01"]) {
      expect(wire, banned).not.toContain(banned);
    }
  });

  it("returns an empty array for jobs without conditions to distinguish closed candidates", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    const view = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      job: { jobConditions?: unknown } | null;
    };
    expect(view.job?.jobConditions).toEqual([]);
  });

  it("omits jobConditions entirely for closed candidates", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(false);
    const jobId = await seedJob(true);
    await seedConditions(jobId);
    const view = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      job: Record<string, unknown> | null;
    };
    expect(view.job).not.toBeNull();
    expect(view.job?.assessment).toBeNull();
    expect(view.job !== null && "jobConditions" in view.job).toBe(false);
    expect(JSON.stringify(view.job)).not.toContain("Hokkaido");
  });

  it("returns null for job_not_found and projects visible job rows", async () => {
    const { personId: staffId } = await staffSession();
    const profile = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Condition" },
      desiredLocations: ["JP-01"],
    });
    expect(
      await loadJobConditionRowViews({ organizationId }, staffId, randomUUID(), profile),
    ).toBeNull();
    const jobId = await seedJob(true);
    const { autoId } = await seedConditions(jobId);
    const rows = await loadJobConditionRowViews({ organizationId }, staffId, jobId, profile);
    expect(rows?.find((row) => row.id === autoId)?.state).toBe("applies");
  });

  it("evaluates occupation rows by id and marks unknown ids indeterminate", async () => {
    const { personId: staffId } = await staffSession();
    const jobId = await seedJob(true);
    const [conditionRow] = await t.db
      .insert(jobConditions)
      .values({
        organizationId,
        jobId,
        text: "Exclude engineers",
        position: 0,
        classification: "auto",
        enabled: true,
        rule: { when: [{ field: "occupation", anyOfTerms: ["エンジニア"] }] },
      })
      .returning({ id: jobConditions.id });
    const engineer = first(
      await t.db
        .insert(occupations)
        .values({
          nameEn: "Software engineer",
          nameJa: "ソフトウェアエンジニア",
          nameZhHans: "软件工程师",
          nameZhHant: "軟體工程師",
        })
        .returning({ id: occupations.id }),
    ).id;
    const sales = first(
      await t.db
        .insert(occupations)
        .values({ nameEn: "Sales", nameJa: "Sales", nameZhHans: "Sales", nameZhHant: "Sales" })
        .returning({ id: occupations.id }),
    ).id;
    const withOccupations = (refs: { id: string; name: string }[]) =>
      candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Hana Condition" },
        desiredOccupations: refs,
      });
    const stateOf = async (refs: { id: string; name: string }[]) =>
      (
        await loadJobConditionRowViews({ organizationId }, staffId, jobId, withOccupations(refs))
      )?.find((view) => view.id === conditionRow?.id)?.state;
    // The stored names are deliberately the WRONG word: the row decides, never the document.
    expect(await stateOf([{ id: engineer, name: "Sales" }])).toBe("applies");
    expect(await stateOf([{ id: sales, name: "エンジニア" }])).toBe("does_not_apply");
    expect(await stateOf([{ id: randomUUID(), name: "エンジニア" }])).toBe("unknown");
  });
});

describe("summarizes concurrent active candidacies in the same organization (D-056)", () => {
  /** The loader's `?job=` projection, narrowed to the concurrency fact. */
  async function concurrentOf(
    cookie: string,
    personId: string,
    jobId: string,
  ): Promise<{ otherJobTitle: string } | undefined> {
    const view = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      job: { concurrent?: { otherJobTitle: string } } | null;
    };
    expect(view.job).not.toBeNull();
    return view.job?.concurrent;
  }

  it("names the other active job when viewing either A or B", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    const jobB = await seedJob(true, organizationId, "Backend development");
    await openCandidacyForTest(getDb(), { personId, jobId: jobA });
    await openCandidacyForTest(getDb(), { personId, jobId: jobB });

    expect(await concurrentOf(cookie, personId, jobA)).toEqual({
      otherJobTitle: "Backend development",
    });
    expect(await concurrentOf(cookie, personId, jobB)).toEqual({ otherJobTitle: "SRE Lead" });
  });

  it("omits concurrent for missing or terminal candidacies and without other active jobs", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    const jobB = await seedJob(true, organizationId, "Backend development");

    // A has no candidacy (only B is ACTIVE), so A's room omits the line.
    const onB = await openCandidacyForTest(getDb(), { personId, jobId: jobB });
    expect(await concurrentOf(cookie, personId, jobA)).toBeUndefined();

    // Only A is ACTIVE. Close B before applying to A.
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: onB.candidacy.id,
      to: "withdrawn",
    });
    const onA = await openCandidacyForTest(getDb(), { personId, jobId: jobA });
    expect(await concurrentOf(cookie, personId, jobA)).toBeUndefined();

    // A is TERMINAL. Even after B becomes ACTIVE again, A's room omits the line.
    await openCandidacyForTest(getDb(), { personId, jobId: jobB });
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: onA.candidacy.id,
      to: "declined",
    });
    expect(await concurrentOf(cookie, personId, jobA)).toBeUndefined();
  });

  it("names only the most recently advanced concurrent job", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    const jobB = await seedJob(true, organizationId, "Backend development");
    const jobC = await seedJob(true, organizationId, "Data Platform");
    const base = Date.now();
    await openCandidacyForTest(getDb(), { personId, jobId: jobA, occurredAt: new Date(base) });
    const onB = await openCandidacyForTest(getDb(), {
      personId,
      jobId: jobB,
      occurredAt: new Date(base + 1_000),
    });
    await openCandidacyForTest(getDb(), {
      personId,
      jobId: jobC,
      occurredAt: new Date(base + 2_000),
    });

    // C applied last — the latest-progressed other seat names the line.
    expect(await concurrentOf(cookie, personId, jobA)).toEqual({ otherJobTitle: "Data Platform" });

    // B progresses (interviewing) — the line follows state_changed_at, not apply order.
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: onB.candidacy.id,
      to: "interviewing",
      occurredAt: new Date(base + 3_000),
    });
    expect(await concurrentOf(cookie, personId, jobA)).toEqual({
      otherJobTitle: "Backend development",
    });
  });
});

describe("evaluation request form data and requested=1", () => {
  it("always includes organization members and jobs including drafts in requestForm", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const draftJob = await seedJob(false); // drafts included — the pools posture
    const view = viewOf(await runLoader(personId, cookie)) as {
      requestForm: {
        members: Array<{ personId: string }>;
        jobs: Array<{ jobId: string }>;
      };
      requested: boolean;
    };
    expect(view.requestForm.members.map((member) => member.personId)).toContain(staffId);
    expect(view.requestForm.jobs.map((job) => job.jobId)).toContain(draftJob);
    expect(view.requested).toBe(false);
  });

  it("sets requested for the confirmation note on requested=1", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const view = viewOf(await runLoader(personId, cookie, "?requested=1")) as {
      requested: boolean;
    };
    expect(view.requested).toBe(true);
  });
});

describe("loading and resolving openRequest", () => {
  it("clears openRequest after detailed evaluation but not a quick room rating", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);

    // Before any request: no open fact.
    const before = viewOf(await runLoader(personId, cookie)) as { openRequest: unknown };
    expect(before.openRequest).toBeNull();

    await runAction(personId, cookie, {
      _action: "request-evaluation",
      evaluatorPersonId: staffId,
      jobId,
    });
    const after = viewOf(await runLoader(personId, cookie)) as {
      openRequest: { requestId: string; evaluatorPersonId: string; createdAt: string } | null;
    };
    expect(after.openRequest).not.toBeNull();
    expect(after.openRequest?.evaluatorPersonId).toBe(staffId);
    const [row] = await t.db.select().from(evaluationRequests);
    expect(after.openRequest?.requestId).toBe(row?.id);

    // The room's own quick grade is a different fact: the open request stays.
    await runAction(personId, cookie, {
      _action: "save-evaluation",
      grade: "A",
      note: "",
    });
    const quick = viewOf(await runLoader(personId, cookie)) as { openRequest: unknown };
    expect(quick.openRequest).not.toBeNull();
    // The evaluator saving the request's item consumes it.
    await saveEvaluationRequestItem(
      getDb(),
      { organizationId },
      {
        requestId: row?.id ?? "",
        personId,
        actorPersonId: staffId,
        grade: "A",
        aspectAnswers: [],
        note: "",
      },
    );
    const graded = viewOf(await runLoader(personId, cookie)) as { openRequest: unknown };
    expect(graded.openRequest).toBeNull();
  });
});

describe("echoes the completed star, unstar or add-to-pool action to fetchers", () => {
  it("returns star or unstar in hand.verb and includes poolId for panel additions", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    // Only candidates seen by this organization can enter its pool. Draw one for its job.
    await surfaceForTest(t.db, { organizationId, personId });
    const poolId = first(
      await t.db
        .insert(talentPools)
        .values({ organizationId, kind: "pool", name: "Prospect" })
        .returning(),
    ).id;

    expect(await runAction(personId, cookie, { _action: "star", _panel: "1" })).toEqual({
      ok: true,
      hand: { verb: "star" },
    });
    expect(await runAction(personId, cookie, { _action: "unstar", _panel: "1" })).toEqual({
      ok: true,
      hand: { verb: "unstar" },
    });
    expect(
      await runAction(personId, cookie, { _action: "add-to-pool", poolId, _panel: "1" }),
    ).toEqual({ ok: true, hand: { verb: "add-to-pool", poolId } });
    // The marker-less (no-JS) leg keeps the redirect round-trip.
    const redirected = (await runAction(personId, cookie, { _action: "star" })) as Response;
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBe(`/candidates/${personId}`);
  });
});

describe("treats candidates unseen by the organization as missing", () => {
  /** Every table a room hand writes, counted. */
  async function handRowCounts() {
    return {
      evaluations: (await t.db.select().from(candidateEvaluations)).length,
      evaluationRequests: (await t.db.select().from(evaluationRequests)).length,
      evaluationRequestItems: (await t.db.select().from(evaluationRequestItems)).length,
      verifications: (await t.db.select().from(verificationAnnotations)).length,
      materialRequests: (await t.db.select().from(materialRequests)).length,
      interests: (await t.db.select().from(interests)).length,
      pools: (await t.db.select().from(talentPools)).length,
      poolMembers: (await t.db.select().from(talentPoolMembers)).length,
      declines: (await t.db.select().from(matchDeclines)).length,
      releasedDeclines: (await t.db.select().from(matchDeclines)).filter(
        (row) => row.releasedAt !== null,
      ).length,
    };
  }

  it("returns identical status and body for unseen candidates and random ids", async () => {
    const { cookie } = await staffSession();
    const personId = await seedUnsurfacedCandidate(true);
    // A draw for another organization's job does not count as a local appearance.
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Another Company" }).returning(),
    ).id;
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId });
    const calls = await recordProfileReturns();
    expect(await runLoader(personId, cookie)).toEqual(await runLoader(randomUUID(), cookie));
    expect(calls).toEqual([]);
  });

  it("restricts candidates seen only through assigned jobs to assignees or admins after the last assignee leaves", async () => {
    const assignee = await staffSession();
    const colleague = await staffSession();
    const admin = await staffSession("admin");
    const personId = await seedUnsurfacedCandidate(true);
    const keptJobId = await seedJob(true, organizationId, "Confidential role");
    await saveJobPeople(
      getDb(),
      { organizationId },
      {
        jobId: keptJobId,
        actorPersonId: null,
        people: { owners: [assignee.personId], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      getDb(),
      { organizationId },
      { jobId: keptJobId, assigneeOnly: true, actorPersonId: assignee.personId },
    );
    await surfaceForTest(t.db, { organizationId, personId, jobId: keptJobId });
    const opens = async (cookie: string) => viewOf(await runLoader(personId, cookie)) !== null;

    expect(await opens(assignee.cookie)).toBe(true);
    for (const { cookie } of [colleague, admin]) {
      expect(await runLoader(personId, cookie)).toEqual(await runLoader(randomUUID(), cookie));
      const notFound = await runAction("not-a-uuid", cookie, { _action: "star", _panel: "1" });
      expect(await runAction(personId, cookie, { _action: "star", _panel: "1" })).toEqual(notFound);
    }
    await removeOrgMember(getDb(), { organizationId }, { personId: assignee.personId });
    expect(await opens(admin.cookie)).toBe(true);
    expect(await runLoader(personId, colleague.cookie)).toEqual(
      await runLoader(randomUUID(), colleague.cookie),
    );
  });

  it("returns 404 without writes for every action on unseen candidates as for malformed ids", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedUnsurfacedCandidate(true);
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Another Company" }).returning(),
    ).id;
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId });
    const jobId = await seedJob(true);
    const poolId = first(
      await t.db
        .insert(talentPools)
        .values({ organizationId, kind: "pool", name: "Prospect" })
        .returning(),
    ).id;
    const decline = await withTransaction(getDb(), (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId,
          seat: { kind: "job", jobId },
          kind: "requirements_unmet",
          decidedBy: staffId,
        },
      ),
    );
    const before = await handRowCounts();
    const notFound = await runAction("not-a-uuid", cookie, { _action: "star", _panel: "1" });
    expect(statusOf(notFound)).toBe(404);

    const bodies: Record<string, string | readonly string[]>[] = [
      { _action: "save-evaluation", grade: "A", note: "Good", _panel: "1" },
      { _action: "verify-claim", claimPath: "/work/0", state: "verified", _panel: "1" },
      { _action: "star", _panel: "1" },
      { _action: "unstar", _panel: "1" },
      { _action: "release-decline", declineId: decline.id, _panel: "1" },
      { _action: "add-to-pool", poolId, _panel: "1" },
      { _action: "request-evaluation", evaluatorPersonId: staffId, jobId, _panel: "1" },
      { _action: "file-material-request", jobId, kind: "other", detail: "Resume", _panel: "1" },
      { _action: "propose", jobIds: [jobId], _panel: "1" },
      { _action: "no-such-hand", _panel: "1" },
    ];
    for (const body of bodies) {
      expect(await runAction(personId, cookie, body), String(body._action)).toEqual(notFound);
    }
    expect(await handRowCounts()).toEqual(before);
  });
});

describe("save-evaluation with no selection records no grade (D-221)", () => {
  it("saves a null grade without a submitted or initial value and reloads it without a 400", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);

    const result = await runAction(personId, cookie, {
      _action: "save-evaluation",
      _panel: "1",
      note: "One line",
    });
    expect(result).toEqual({ ok: true });
    const view = viewOf(await runLoader(personId, cookie)) as {
      evaluation: { grade: string | null; note: string } | null;
    };
    expect(view.evaluation).toMatchObject({ grade: null, note: "One line" });
  });
});

describe("save-evaluation writes only fields changed since opening", () => {
  type Evaluation = { grade: string | null; note: string } | null;

  /** The room as one member read it: the evaluation and the opened fields its form posts. */
  async function openRoom(
    personId: string,
    cookie: string,
  ): Promise<{ openedGrade: string; openedNote: string }> {
    const view = viewOf(await runLoader(personId, cookie)) as { evaluation: Evaluation };
    return {
      openedGrade: view.evaluation?.grade ?? "",
      openedNote: view.evaluation?.note ?? "",
    };
  }

  /** The other member's quick grade on the pool screen — it posts the grade alone. */
  async function gradeFromPool(cookie: string, personId: string, grade: string): Promise<void> {
    const poolId = first(
      await t.db
        .insert(talentPools)
        .values({ organizationId, kind: "pool", name: `Pool- ${randomUUID()}` })
        .returning(),
    ).id;
    const form = new FormData();
    for (const [key, value] of Object.entries({
      _action: "evaluate-grade",
      _panel: "1",
      personId,
      grade,
    })) {
      form.set(key, value);
    }
    const request = new Request(`http://localhost/pools/${poolId}`, {
      method: "POST",
      body: form,
      headers: { cookie },
    });
    const context = new RouterContextProvider();
    const params = { poolId };
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      result = await poolAction({ request, context, params } as unknown as Parameters<
        typeof poolAction
      >[0]);
      return new Response(null);
    });
    expect(result).toEqual({ ok: true });
  }

  async function savedRow(personId: string) {
    const rows = await t.db
      .select()
      .from(candidateEvaluations)
      .where(eq(candidateEvaluations.personId, personId));
    return rows[0];
  }

  const save = (personId: string, cookie: string, fields: Record<string, string>) =>
    runAction(personId, cookie, { _action: "save-evaluation", _panel: "1", ...fields });

  it("AC1: preserves a concurrent S grade from the talent pool on note-only edits", async () => {
    const a = await staffSession();
    const b = await staffSession();
    const personId = await seedCandidate(true);
    await save(personId, a.cookie, { grade: "B", note: "Initial note" });

    const opened = await openRoom(personId, a.cookie);
    expect(opened).toEqual({ openedGrade: "B", openedNote: "Initial note" });
    await gradeFromPool(b.cookie, personId, "S");

    expect(await save(personId, a.cookie, { ...opened, grade: "B", note: "Revised note" })).toEqual(
      {
        ok: true,
      },
    );
    expect(await savedRow(personId)).toMatchObject({ grade: "S", note: "Revised note" });
  });

  it("AC2: preserves concurrent notes on grade-only edits", async () => {
    const a = await staffSession();
    const b = await staffSession();
    const personId = await seedCandidate(true);
    await save(personId, a.cookie, { grade: "B", note: "Initial note" });

    const openedByA = await openRoom(personId, a.cookie);
    const openedByB = await openRoom(personId, b.cookie);
    await save(personId, b.cookie, { ...openedByB, grade: "B", note: "B note" });

    expect(
      await save(personId, a.cookie, { ...openedByA, grade: "S", note: "Initial note" }),
    ).toEqual({ ok: true });
    expect(await savedRow(personId)).toMatchObject({ grade: "S", note: "B note" });
  });

  it("AC3: keeps a newly assigned grade on note-only submission without a selection", async () => {
    const a = await staffSession();
    const b = await staffSession();
    const personId = await seedCandidate(true);

    const opened = await openRoom(personId, a.cookie);
    expect(opened).toEqual({ openedGrade: "", openedNote: "" });
    await gradeFromPool(b.cookie, personId, "S");

    expect(await save(personId, a.cookie, { ...opened, note: "Note only" })).toEqual({ ok: true });
    expect(await savedRow(personId)).toMatchObject({ grade: "S", note: "Note only" });
  });

  it("AC4: saves the note and null grade on an untouched unrated candidate with initial values (D-221)", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);

    const opened = await openRoom(personId, cookie);
    const result = await save(personId, cookie, { ...opened, note: "One line" });
    expect(statusOf(result)).toBeUndefined();
    expect(result).toEqual({ ok: true });
    const view = viewOf(await runLoader(personId, cookie)) as { evaluation: Evaluation };
    expect(view.evaluation).toMatchObject({ grade: null, note: "One line" });
  });

  it("AC5: clears the note without changing the grade", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    await save(personId, cookie, { grade: "A", note: "Note to delete" });

    const opened = await openRoom(personId, cookie);
    expect(await save(personId, cookie, { ...opened, grade: "A", note: "" })).toEqual({ ok: true });
    expect(await savedRow(personId)).toMatchObject({ grade: "A", note: "" });
  });

  it("AC6: accepts unchanged input without rewriting rows or losing concurrent grades", async () => {
    const a = await staffSession();
    const b = await staffSession();
    const personId = await seedCandidate(true);
    await save(personId, a.cookie, { grade: "B", note: "Unchanged note" });

    const opened = await openRoom(personId, a.cookie);
    const before = await savedRow(personId);
    expect(
      await save(personId, a.cookie, { ...opened, grade: "B", note: "Unchanged note" }),
    ).toEqual({ ok: true });
    expect((await savedRow(personId))?.updatedAt).toEqual(before?.updatedAt);

    await gradeFromPool(b.cookie, personId, "S");
    const afterPool = await savedRow(personId);
    expect(
      await save(personId, a.cookie, { ...opened, grade: "B", note: "Unchanged note" }),
    ).toEqual({ ok: true });
    expect(await savedRow(personId)).toEqual(afterPool);
    expect(afterPool).toMatchObject({ grade: "S", note: "Unchanged note" });

    // A never-evaluated candidate posted untouched still gets the None row (D-221).
    const untouched = await seedCandidate(true);
    const openedEmpty = await openRoom(untouched, a.cookie);
    expect(await save(untouched, a.cookie, { ...openedEmpty, note: "" })).toEqual({ ok: true });
    expect(await savedRow(untouched)).toMatchObject({ grade: null, note: "" });
  });

  it("AC7: writes fields lacking initial values and rejects invalid initial grades with 400 and no writes", async () => {
    const a = await staffSession();
    const b = await staffSession();
    const personId = await seedCandidate(true);
    await save(personId, a.cookie, { grade: "B", note: "Initial note" });
    await gradeFromPool(b.cookie, personId, "S");

    // No opened fields: today's behaviour, both written.
    expect(await save(personId, a.cookie, { grade: "B", note: "Initial note" })).toEqual({
      ok: true,
    });
    expect(await savedRow(personId)).toMatchObject({ grade: "B", note: "Initial note" });

    // Only the opened note travels: the grade has nothing to compare with and is written.
    await gradeFromPool(b.cookie, personId, "S");
    expect(
      await save(personId, a.cookie, {
        openedNote: "Initial note",
        grade: "A",
        note: "Initial note",
      }),
    ).toEqual({ ok: true });
    expect(await savedRow(personId)).toMatchObject({ grade: "A", note: "Initial note" });

    const before = await savedRow(personId);
    const forged = await save(personId, a.cookie, {
      openedGrade: "C",
      openedNote: "Initial note",
      grade: "S",
      note: "Unwritten note",
    });
    expect(statusOf(forged)).toBe(400);
    expect(await savedRow(personId)).toEqual(before);
  });

  it("AC8: ignores CRLF versus LF differences to preserve concurrent notes", async () => {
    // A urlencoded body, the fetcher's default: multipart would rewrite every
    // line break to CRLF on the wire and the two spellings would never meet.
    async function saveUrlencoded(
      personId: string,
      cookie: string,
      fields: Record<string, string>,
    ): Promise<unknown> {
      const request = new Request(`http://localhost/candidates/${personId}`, {
        method: "POST",
        headers: { cookie, "accept-language": "en" },
        body: new URLSearchParams({ _action: "save-evaluation", _panel: "1", ...fields }),
      });
      const context = new RouterContextProvider();
      const params = { personId };
      let result: unknown;
      await i18nextMiddleware({ request, context, params } as never, async () => {
        result = await action({ request, params, context } as unknown as Parameters<
          typeof action
        >[0]);
        return new Response(null);
      });
      return result;
    }

    for (const [posted, opened] of [
      ["First line\r\nSecond line", "First line\nSecond line"],
      ["First line\nSecond line", "First line\r\nSecond line"],
    ] as const) {
      const a = await staffSession();
      const b = await staffSession();
      const personId = await seedCandidate(true);
      await save(personId, a.cookie, { grade: "B", note: "First line\nSecond line" });
      const openedByB = await openRoom(personId, b.cookie);
      await save(personId, b.cookie, { ...openedByB, grade: "B", note: "B note" });

      expect(
        await saveUrlencoded(personId, a.cookie, {
          openedGrade: "B",
          openedNote: opened,
          grade: "S",
          note: posted,
        }),
      ).toEqual({ ok: true });
      expect(await savedRow(personId)).toMatchObject({ grade: "S", note: "B note" });
    }
  });

  it("AC9: allows grade edits with existing notes over 300 characters but rejects edited overlong notes with 400", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    await save(personId, cookie, { grade: "B", note: "Short note" });
    const longNote = "€".repeat(400);
    await t.db
      .update(candidateEvaluations)
      .set({ note: longNote })
      .where(eq(candidateEvaluations.personId, personId));

    const opened = await openRoom(personId, cookie);
    expect(opened.openedNote).toBe(longNote);
    expect(await save(personId, cookie, { ...opened, grade: "S", note: longNote })).toEqual({
      ok: true,
    });
    expect(await savedRow(personId)).toMatchObject({ grade: "S", note: longNote });

    const refused = await save(personId, cookie, {
      openedGrade: "S",
      openedNote: longNote,
      grade: "S",
      note: "b".repeat(301),
    });
    expect(statusOf(refused)).toBe(400);
    // The same sentence a post without the opened fields is refused with.
    const legacy = await save(personId, cookie, { grade: "S", note: "b".repeat(301) });
    expect(statusOf(legacy)).toBe(400);
    expect(errorOf(refused)).toBe(errorOf(legacy));
    expect(await savedRow(personId)).toMatchObject({ grade: "S", note: longNote });
  });
});

describe("team evaluation summary in itemEvaluations", () => {
  type RollupRow = {
    requestId: string;
    jobId: string | null;
    agreementId: string | null;
    jobTitle: string | null;
    evaluatorName: string | null;
    origin: string;
    evaluatedAt: string;
    evaluation: { grade: string | null; note: string; aspectAnswers: unknown[] };
  };
  const rollupOf = (result: unknown) =>
    (viewOf(result) as { itemEvaluations: RollupRow[] }).itemEvaluations;

  it("AC7: shows reviewer, job, overall grade and comments to members, denying evaluators and excluding unassigned restricted jobs", async () => {
    const requester = await staffSession();
    const evaluator = await staffSession();
    const reader = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);

    // Before any save: the rollup is empty for everyone.
    expect(rollupOf(await runLoader(personId, reader.cookie))).toEqual([]);

    await runAction(personId, requester.cookie, {
      _action: "request-evaluation",
      evaluatorPersonId: evaluator.personId,
      jobId,
    });
    const [request] = await t.db.select().from(evaluationRequests);
    // Unevaluated: still nothing to roll up.
    expect(rollupOf(await runLoader(personId, reader.cookie))).toEqual([]);
    await saveEvaluationRequestItem(
      getDb(),
      { organizationId },
      {
        requestId: request?.id ?? "",
        personId,
        actorPersonId: evaluator.personId,
        grade: "A",
        aspectAnswers: [
          { aspect: "Design skills", type: "text", answer: "Appropriate abstraction" },
        ],
        note: "Clear explanation of design.",
      },
    );
    const rows = rollupOf(await runLoader(personId, reader.cookie));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      requestId: request?.id,
      jobId,
      jobTitle: "SRE Lead",
      evaluatorName: "Staff Member",
      origin: "manual",
      evaluation: {
        grade: "A",
        note: "Clear explanation of design.",
        aspectAnswers: [
          { aspect: "Design skills", type: "text", answer: "Appropriate abstraction" },
        ],
      },
    });
    // The requester's own loader carries the same row — the room gate is the reader rule.
    expect(rollupOf(await runLoader(personId, requester.cookie))).toHaveLength(1);

    // The evaluator seat never enters the room (the shared full-staff subtraction).
    const seat = await staffSession("evaluator");
    const thrown = await runLoader(personId, seat.cookie).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((thrown as { init?: { status?: number } } | undefined)?.init?.status).toBe(403);

    // An assignee_only job: its owner files the request; the row is absent for non-assignees.
    const confidentialJobId = await seedJob(true, organizationId, "Confidential role");
    await saveJobPeople(
      getDb(),
      { organizationId },
      {
        jobId: confidentialJobId,
        actorPersonId: requester.personId,
        people: { owners: [requester.personId], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      getDb(),
      { organizationId },
      { jobId: confidentialJobId, assigneeOnly: true, actorPersonId: requester.personId },
    );
    await runAction(personId, requester.cookie, {
      _action: "request-evaluation",
      evaluatorPersonId: evaluator.personId,
      jobId: confidentialJobId,
    });
    const confidentialRequest = (await t.db.select().from(evaluationRequests)).find(
      (row) => row.jobId === confidentialJobId,
    );
    await saveEvaluationRequestItem(
      getDb(),
      { organizationId },
      {
        requestId: confidentialRequest?.id ?? "",
        personId,
        actorPersonId: evaluator.personId,
        grade: "S",
        aspectAnswers: [],
        note: "",
      },
    );
    // The assignee (requester) sees both, the non-assignee reader only the normal job's row.
    expect(rollupOf(await runLoader(personId, requester.cookie)).map((row) => row.jobId)).toEqual([
      confidentialJobId,
      jobId,
    ]);
    expect(rollupOf(await runLoader(personId, reader.cookie)).map((row) => row.jobId)).toEqual([
      jobId,
    ]);
  });

  it("includes agreement evaluations with agreementId and null jobId and jobTitle", async () => {
    const evaluator = await staffSession();
    const reader = await staffSession();
    const personId = await seedCandidate(true);
    // The agreed terms, answered proceed — the completion scan's request
    // rides this seat (origin proposal, so no chat is needed: the rollup
    // reader never joins agreements).
    const agreementId = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId,
          threadId: null,
          origin: "proposal",
          recordedByPersonId: reader.personId,
          recordedAt: new Date("2026-08-01T00:00:00Z"),
          answer: "proceed",
          answeredAt: new Date("2026-08-01T01:00:00Z"),
        })
        .returning(),
    ).id;
    const request = first(
      await t.db
        .insert(evaluationRequests)
        .values({
          organizationId,
          jobId: null,
          agreementId,
          requesterPersonId: null,
          evaluatorPersonId: evaluator.personId,
          origin: "interview",
        })
        .returning(),
    );
    await t.db.insert(evaluationRequestItems).values({
      organizationId,
      requestId: request.id,
      personId,
      grade: "A",
      aspectAnswers: [],
      note: "Seat evaluation",
      evaluatedAt: new Date("2026-08-02T00:00:00Z"),
    });
    const rows = rollupOf(await runLoader(personId, reader.cookie));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      requestId: request.id,
      jobId: null,
      agreementId,
      jobTitle: null,
      evaluatorName: "Staff Member",
      origin: "interview",
      evaluatedAt: "2026-08-02T00:00:00.000Z",
      evaluation: { grade: "A", note: "Seat evaluation", aspectAnswers: [] },
    });
  });

  it("AC8: updates only organization evaluations after loading the summary, preserving detailed rows", async () => {
    const requester = await staffSession();
    const evaluator = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    await runAction(personId, requester.cookie, {
      _action: "request-evaluation",
      evaluatorPersonId: evaluator.personId,
      jobId,
    });
    const [request] = await t.db.select().from(evaluationRequests);
    await saveEvaluationRequestItem(
      getDb(),
      { organizationId },
      {
        requestId: request?.id ?? "",
        personId,
        actorPersonId: evaluator.personId,
        grade: "A",
        aspectAnswers: [],
        note: "Request channel comment",
      },
    );
    const itemsBefore = await t.db.select().from(evaluationRequestItems);

    await runAction(personId, requester.cookie, {
      _action: "save-evaluation",
      grade: "B",
      note: "Quick evaluation",
    });
    const view = viewOf(await runLoader(personId, requester.cookie)) as {
      evaluation: { grade: string | null; note: string } | null;
      itemEvaluations: RollupRow[];
    };
    // The organization row carries the quick grade; the rollup row keeps the request path's answer.
    expect(view.evaluation).toMatchObject({ grade: "B", note: "Quick evaluation" });
    expect(view.itemEvaluations).toHaveLength(1);
    expect(view.itemEvaluations[0]?.evaluation).toMatchObject({
      grade: "A",
      note: "Request channel comment",
    });
    expect(await t.db.select().from(evaluationRequestItems)).toEqual(itemsBefore);
  });
});

describe("request-evaluation validation and direct submission", () => {
  it("creates one request and candidate item and returns to the room with job context and requested=1", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    const result = await runAction(
      personId,
      cookie,
      {
        _action: "request-evaluation",
        evaluatorPersonId: staffId,
        jobId,
      },
      `?job=${jobId}`,
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/candidates/${personId}?job=${jobId}&requested=1`,
    );
    const rows = await t.db.select().from(evaluationRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId: organizationId,
      jobId,
      requesterPersonId: staffId,
      evaluatorPersonId: staffId,
    });
    const items = await t.db.select().from(evaluationRequestItems);
    expect(items.map((item) => item.personId)).toEqual([personId]);
  });

  it("returns to the plain room with requested=1 without job context", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    const result = await runAction(personId, cookie, {
      _action: "request-evaluation",
      evaluatorPersonId: staffId,
      jobId,
    });
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/candidates/${personId}?requested=1`,
    );
  });

  it("returns 400 for missing evaluator or job", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);

    const noEvaluator = await runAction(personId, cookie, {
      _action: "request-evaluation",
      jobId,
    });
    expect(statusOf(noEvaluator)).toBe(400);
    expect(errorOf(noEvaluator)).toBe("Select an evaluator.");

    const noJob = await runAction(personId, cookie, {
      _action: "request-evaluation",
      evaluatorPersonId: staffId,
    });
    expect(statusOf(noJob)).toBe(400);
    expect(errorOf(noJob)).toBe("Select a job.");

    // Zero writes on every 400.
    expect(await t.db.select().from(evaluationRequests)).toHaveLength(0);
  });

  it("maps evaluator_not_member to the existing 400 message", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const outsider = await seedCandidate(true); // a person, not an org member
    const jobId = await seedJob(true);
    const result = await runAction(personId, cookie, {
      _action: "request-evaluation",
      evaluatorPersonId: outsider,
      jobId,
    });
    expect(statusOf(result)).toBe(400);
    expect(errorOf(result)).toBe("The selected evaluator is not a member of this organization.");
    expect(await t.db.select().from(evaluationRequests)).toHaveLength(0);
  });
});

describe("pair prerequisites for picker options and card actions (ADR-0143)", () => {
  it("offers only exposed job A and no jobs for candidates without formed pairs", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    await seedJob(true, organizationId, "Unmatched job");
    await seedFormedPair(personId, jobA);

    const view = viewOf(await runLoader(personId, cookie)) as {
      jobOptions: Array<{ jobId: string; title: string }>;
    };
    expect(view.jobOptions.map((option) => option.jobId)).toEqual([jobA]);

    // No agreements means no options. A note replaces the picker, as the unit test verifies.
    const cold = await seedCandidate(true);
    const coldView = viewOf(await runLoader(cold, cookie)) as { jobOptions: unknown[] };
    expect(coldView.jobOptions).toEqual([]);
  });

  it("shows comparisons before pair formation and adds selection rows with provenance afterward (ADR-0143)", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);

    const before = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      job: { assessment: unknown } | null;
      proposal: unknown[];
    };
    expect(before.job).not.toBeNull();
    // Reading remains unrestricted (ADR-0143). The comparison table always renders.
    expect(before.job?.assessment).not.toBeNull();
    expect(before.proposal).toEqual([]);

    await seedFormedPair(personId, jobId);
    const after = viewOf(await runLoader(personId, cookie)) as {
      proposal: Array<{
        jobId: string;
        proposable: boolean;
        origin?: { kind: string };
        current: unknown;
        assessment: Record<string, string> | null;
      }>;
    };
    // The picker is independent of the `?job=` context and folds the same
    // five verdicts the comparison table renders.
    expect(after.proposal).toHaveLength(1);
    expect(after.proposal[0]).toMatchObject({
      jobId,
      proposable: true,
      origin: { kind: "matched" },
      current: null,
    });
    expect(after.proposal[0]?.assessment).toEqual({
      occupation: "no_condition",
      location: "inside",
      salary: "inside",
      workstyle: "inside",
      employment: "not_declared",
    });
  });

  it("rejects proposals for unformed pairs with localized 400 pair_not_formed and no writes", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);

    const result = await runAction(personId, cookie, { _action: "propose", jobIds: [jobId] });
    expect(statusOf(result)).toBe(400);
    expect(errorOf(result)).toBe(
      "You can propose only to a candidate who is matched to one of the company's jobs, or who told you they're interested from search.",
    );
    expect(await t.db.select().from(interests)).toEqual([]);
  });
});

describe("proposing terms independent of jobs", () => {
  const termsOf = (view: unknown) =>
    (view as { proposalTerms: { current: { state: string } | null } | null }).proposalTerms;

  it("creates one proposal agreement without interests or threads and disables the pending terms row", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    await seedFormedPair(personId, jobA);
    const before = viewOf(await runLoader(personId, cookie));
    expect(termsOf(before)).toEqual({ current: null });
    const calls = await recordSelectionCommits(onTestFinished);

    const result = await runAction(
      personId,
      cookie,
      { _action: "propose", terms: "1" },
      `?job=${jobA}`,
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    const rows = await t.db.select().from(agreements);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId,
      personId,
      origin: "proposal",
      threadId: null,
      recordedByPersonId: staffId,
      answer: null,
    });
    expect(await t.db.select().from(interests)).toEqual([]);
    expect(await t.db.select().from(threads)).toEqual([]);
    const after = viewOf(await runLoader(personId, cookie));
    expect(termsOf(after)).toMatchObject({ current: { state: "waiting" } });
    expect(calls).toStrictEqual([
      {
        event: "terms_proposed",
        personId,
        organizationId,
        occurrenceId: expect.any(String),
        agreementId: rows[0]?.id,
        occurredAt: rows[0]?.recordedAt.toISOString(),
        rearmed: false,
      },
    ]);
    // The standing question refuses a second terms proposal with its own label.
    const again = await runAction(personId, cookie, { _action: "propose", terms: "1" });
    expect(statusOf(again)).toBe(400);
    expect(calls).toHaveLength(1);
    expect(errorOf(again)).toBe(
      "These terms are awaiting an answer or selection on them is still open.",
    );
    expect(await t.db.select().from(agreements)).toHaveLength(1);
  });

  it("records two offers and one agreement with one notice, permits reproposal after decline and rejects empty submissions", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    const jobB = await seedJob(true, organizationId, "SRE");
    await seedFormedPair(personId, jobA);
    const result = await runAction(
      personId,
      cookie,
      { _action: "propose", jobIds: [jobA, jobB], terms: "1", _panel: "1" },
      `?job=${jobA}`,
    );
    expect(result).toEqual({
      ok: true,
      proposed: [
        { jobId: jobA, state: "waiting" },
        { jobId: jobB, state: "waiting" },
      ],
      proposedTerms: true,
    });
    expect(await t.db.select().from(interests)).toHaveLength(2);
    const [record] = await t.db.select().from(agreements);
    expect(record).toMatchObject({ origin: "proposal", answer: null });
    const deliveries = (await t.db.select().from(notificationDeliveries)).filter(
      (delivery) => delivery.channel === "in_app",
    );
    expect(deliveries.map((delivery) => delivery.kind)).toEqual(["proposal_received"]);

    // The person passes on the terms: the picker's row reads passed and is checkable again.
    const [candidate] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    await answerProposal(getDb(), {
      personToken: candidate?.subjectToken as string,
      organizationId,
      agreementId: record?.id as string,
      answer: "pass",
    });
    expect(termsOf(viewOf(await runLoader(personId, cookie)))).toMatchObject({
      current: { state: "passed" },
    });
    const calls = await recordSelectionCommits(onTestFinished);
    const again = await runAction(personId, cookie, { _action: "propose", terms: "1" }, "", true);
    expect((again as Response).status).toBe(302);
    expect(calls).toEqual([]);
    expect(await t.db.select().from(agreements)).toHaveLength(2);

    const nothing = await runAction(personId, cookie, { _action: "propose" });
    expect(statusOf(nothing)).toBe(400);
  });
});

describe("proposals from matched candidate cards", () => {
  it.each([true, false])("passes request GPC (%s) through the matched picker", async (gpc) => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const matchedJobId = await seedJob(true, organizationId, "Current job");
    await seedStandingCard(personId, matchedJobId);
    const calls = await recordSelectionCommits(onTestFinished);
    expect(
      await runAction(
        personId,
        cookie,
        { _action: "propose", matchedJobId, terms: "1", _panel: "1" },
        "",
        gpc,
      ),
    ).toMatchObject({ ok: true, proposedTerms: true });
    expect(calls).toMatchObject(gpc ? [] : [{ personId, organizationId, event: "terms_proposed" }]);
  });

  it("atomically passes the omitted current job when offering another and skips the pass when offering only the current job", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const matched = await seedJob(true, organizationId, "Current job");
    const other = await seedJob(true, organizationId, "Another job");
    await seedStandingCard(personId, matched);

    const lowered = await runAction(personId, cookie, {
      _action: "propose",
      jobIds: [other],
      matchedJobId: matched,
      _panel: "1",
    });
    expect(lowered).toMatchObject({ ok: true, proposed: [{ jobId: other, state: "waiting" }] });
    const offered = await t.db.select().from(interests);
    expect(offered.map((row) => row.jobId)).toEqual([other]);
    const [pass] = await t.db.select().from(matchDeclines);
    expect(pass).toMatchObject({
      kind: "match_passed",
      jobId: matched,
      personId,
      decidedBy: staffId,
      note: null,
      releasedAt: null,
    });

    // The matched job checked: a plain proposal, no pass.
    const again = await seedCandidate(true);
    await seedStandingCard(again, matched);
    const kept = await runAction(again, cookie, {
      _action: "propose",
      jobIds: [matched],
      matchedJobId: matched,
      _panel: "1",
    });
    expect(kept).toMatchObject({ ok: true, proposed: [{ jobId: matched, state: "waiting" }] });
    expect(await t.db.select().from(matchDeclines)).toHaveLength(1);

    // A malformed matchedJobId is a bad submission, never a cast error.
    const malformed = await runAction(personId, cookie, {
      _action: "propose",
      jobIds: [other],
      matchedJobId: "garbage",
    });
    expect(statusOf(malformed)).toBe(400);
  });
});

describe("proposal options for /candidates/:personId", () => {
  async function runOptions(personId: string, cookie: string): Promise<unknown> {
    const request = new Request(`http://localhost/candidates/${personId}/proposal-options`, {
      headers: { cookie },
    });
    const context = new RouterContextProvider();
    const params = { personId };
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      try {
        result = await optionsLoader({ request, params, context } as unknown as Parameters<
          typeof optionsLoader
        >[0]);
      } catch (thrown) {
        result = thrown;
      }
      return new Response(null);
    });
    return result;
  }

  it("matches the detail picker and agreement row for formed pairs and returns empty or 404 for self and invalid ids", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    const jobB = await seedJob(true, organizationId, "SRE");
    await seedFormedPair(personId, jobA);
    const result = (await runOptions(personId, cookie)) as {
      options: Array<{ jobId: string; proposable: boolean; origin?: unknown }>;
      terms: { current: unknown } | null;
    };
    expect(result.options.map((row) => row.jobId).sort()).toEqual([jobA, jobB].sort());
    expect(result.options.find((row) => row.jobId === jobA)?.origin).toMatchObject({
      kind: "matched",
    });
    expect(result.terms).toMatchObject({ current: null });
    // The picker's rows agree with the detail page's own read.
    const view = viewOf(await runLoader(personId, cookie)) as {
      proposal: Array<{ jobId: string }>;
    };
    expect(view.proposal.map((row) => row.jobId).sort()).toEqual(
      result.options.map((row) => row.jobId).sort(),
    );
    expect(await runOptions(staffId, cookie)).toEqual({ options: [], terms: null });
    expect(statusOf(await runOptions("garbage", cookie))).toBe(404);
  });
});

describe("proposing as the sole employer action within a match (AC1)", () => {
  it("writes three offers without a note and returns to the same job context", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    const jobB = await seedJob(true, organizationId, "SRE");
    const jobC = await seedJob(true, organizationId, "Platform");
    // The premise is a formed pair with ANY of the organization's jobs.
    await seedFormedPair(personId, jobA);

    const result = await runAction(
      personId,
      cookie,
      { _action: "propose", jobIds: [jobA, jobB, jobC] },
      `?job=${jobA}`,
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/candidates/${personId}?job=${jobA}`,
    );

    const rows = await t.db.select().from(interests);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.jobId))).toEqual(new Set([jobA, jobB, jobC]));
    const [staff] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, staffId));
    const [candidate] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    for (const row of rows) {
      expect(row).toMatchObject({
        organizationId,
        direction: "job_to_person",
        kind: "offered",
        provenance: "provided",
        actorToken: staff?.subjectToken,
        personToken: candidate?.subjectToken,
        rationale: null,
      });
    }

    // The picker now reads every row as waiting and none as checkable.
    const view = viewOf(await runLoader(personId, cookie)) as {
      proposal: Array<{ jobId: string; current: { state: string } | null }>;
    };
    expect(view.proposal.map((row) => row.current?.state)).toEqual([
      "waiting",
      "waiting",
      "waiting",
    ]);
  });

  it("rejects the whole batch with cannot_propose without reasons or writes for ineligible jobs", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "SRE Lead");
    const jobC = await seedJob(true, organizationId, "Platform");
    await seedFormedPair(personId, jobA);
    // An active selection record on job C makes every OTHER job ineligible
    // (the engine's own one-active-pair gate, ADR-0136) — the picker says so
    // first, and the write refuses without naming why.
    await openCandidacyForTest(t.db, { personId, jobId: jobC });
    const view = viewOf(await runLoader(personId, cookie)) as {
      proposal: Array<{ jobId: string; proposable: boolean }>;
    };
    expect(view.proposal.find((row) => row.jobId === jobA)?.proposable).toBe(false);
    expect(view.proposal.find((row) => row.jobId === jobC)?.proposable).toBe(true);

    const before = (await t.db.select().from(interests)).length;
    const refused = await runAction(personId, cookie, {
      _action: "propose",
      jobIds: [jobA, jobC],
    });
    expect(statusOf(refused)).toBe(400);
    expect(errorOf(refused)).toBe("Cannot propose.");
    expect(String(errorOf(refused))).not.toMatch(/selection|candidacy|terms/i);
    expect(await t.db.select().from(interests)).toHaveLength(before);
  });

  it("creates mutual interest immediately when the candidate was already interested", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    const [candidate] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    // The candidate's own verb first — the same choke, the other direction
    // (the inbound arm forms the pair by itself).
    await recordInterest(
      getDb(),
      { organizationId },
      {
        actorToken: candidate?.subjectToken as string,
        direction: "person_to_job",
        kind: "interested",
        personToken: candidate?.subjectToken as string,
        jobId,
      },
    );

    const result = await runAction(
      personId,
      cookie,
      { _action: "propose", jobIds: [jobId], _panel: "1" },
      `?job=${jobId}`,
    );
    expect(result).toEqual({ ok: true, proposed: [{ jobId, state: "mutual" }] });

    // The pair folds to mutual and the picker says so.
    const view = viewOf(await runLoader(personId, cookie)) as {
      proposal: Array<{
        jobId: string;
        origin?: { kind: string };
        current: { state: string; threadId?: string | null } | null;
      }>;
    };
    expect(view.proposal[0]).toMatchObject({
      jobId,
      origin: { kind: "expressed_interest" },
      current: { state: "mutual" },
    });
    expect(view.proposal[0]?.current?.threadId).toEqual(expect.any(String));
  });

  it("returns already_proposed for pending and mutual pairs but allows reproposal after decline (AC2)", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    await seedFormedPair(personId, jobId);
    const [candidate] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    const token = candidate?.subjectToken as string;

    const first = await runAction(personId, cookie, {
      _action: "propose",
      jobIds: [jobId],
      _panel: "1",
    });
    expect(first).toEqual({ ok: true, proposed: [{ jobId, state: "waiting" }] });
    const again = await runAction(personId, cookie, {
      _action: "propose",
      jobIds: [jobId],
      _panel: "1",
    });
    expect(statusOf(again)).toBe(400);
    expect(errorOf(again)).toBe(
      "This job is already proposed and awaiting their answer, or mutual.",
    );
    expect(await t.db.select().from(interests)).toHaveLength(1);

    // After a pass, the employer sees the prompt to propose again.
    // The same job must be eligible for a new proposal.
    await recordInterest(
      getDb(),
      { organizationId },
      { actorToken: token, direction: "person_to_job", kind: "passed", personToken: token, jobId },
    );
    const passedView = viewOf(await runLoader(personId, cookie)) as {
      proposal: Array<{ current: { state: string } | null }>;
    };
    expect(passedView.proposal[0]?.current).toMatchObject({ state: "passed" });
    const reproposed = await runAction(personId, cookie, {
      _action: "propose",
      jobIds: [jobId],
      _panel: "1",
    });
    expect(reproposed).toEqual({ ok: true, proposed: [{ jobId, state: "waiting" }] });
    expect(await t.db.select().from(interests)).toHaveLength(3);
    // A pass notifies nobody: one proposal_received per proposal, nothing for the pass.
    const deliveries = (await t.db.select().from(notificationDeliveries)).filter(
      (delivery) => delivery.channel === "in_app",
    );
    expect(deliveries.map((delivery) => delivery.kind)).toEqual([
      "proposal_received",
      "proposal_received",
    ]);
  });

  it("rejects missing, malformed and duplicate jobIds with 400 and no writes including panel posts", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    await seedFormedPair(personId, jobId);

    const bodies: Array<Record<string, string | readonly string[]>> = [
      { _action: "propose" },
      { _action: "propose", jobIds: ["not-a-uuid"] },
      { _action: "propose", jobIds: [jobId, jobId] },
      { _action: "propose", jobIds: [jobId, "not-a-uuid"], _panel: "1" },
    ];
    for (const body of bodies) {
      const result = await runAction(personId, cookie, body);
      expect(statusOf(result), JSON.stringify(body)).toBe(400);
    }
    expect(await t.db.select().from(interests)).toEqual([]);
  });

  it("rejects self-pair submissions with 400 and no writes", async () => {
    const { personId: staffPersonId, cookie } = await staffSession();
    const jobId = await seedJob(true);

    const result = await runAction(staffPersonId, cookie, { _action: "propose", jobIds: [jobId] });

    expect(statusOf(result)).toBe(400);
    expect(await t.db.select().from(interests)).toEqual([]);
  });
});

describe("loading and releasing room declines", () => {
  it("removes active view.declines after release and rejects repeat release with 400", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const candidateId = await seedCandidate(true);
    const jobId = await seedJob(true);
    const registered = await withTransaction(getDb(), (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: candidateId,
          seat: { kind: "job", jobId },
          kind: "company_unfit",
          note: "Decision note",
          decidedBy: staffId,
        },
      ),
    );

    const view = viewOf(await runLoader(candidateId, cookie)) as {
      declines: { id: string; kind: string; jobTitle: string; note: string | null }[];
    };
    expect(view.declines).toHaveLength(1);
    expect(view.declines[0]).toMatchObject({
      id: registered.id,
      kind: "company_unfit",
      jobTitle: "SRE Lead",
      note: "Decision note",
    });

    // Release through the room's compensating verb (PRG redirect on success).
    const released = await runAction(candidateId, cookie, {
      _action: "release-decline",
      declineId: registered.id,
    });
    expect(released).toBeInstanceOf(Response);
    expect((released as Response).status).toBe(302);
    const after = viewOf(await runLoader(candidateId, cookie)) as { declines: unknown[] };
    expect(after.declines).toHaveLength(0);

    // Idempotence surfaces as the typed 400, never a second write.
    const again = await runAction(candidateId, cookie, {
      _action: "release-decline",
      declineId: registered.id,
    });
    expect(statusOf(again)).toBe(400);
    expect(await runAction(candidateId, cookie, { _action: "release-decline" })).toSatisfy(
      (result) => statusOf(result) === 400,
    );
  });

  it("sets declinedElsewhere only for another job's decline, excluding company_unfit and current job declines", async () => {
    const { cookie } = await staffSession();
    const candidateId = await seedCandidate(true);
    const jobA = await seedJob(true, organizationId, "Another PM");
    const jobB = await seedJob(true, organizationId, "SRE Lead");

    // No history: absent.
    const bare = viewOf(await runLoader(candidateId, cookie, `?job=${jobB}`)) as {
      job: { declinedElsewhere?: unknown };
    };
    expect(bare.job.declinedElsewhere).toBeUndefined();

    // A job-scoped decline on ANOTHER job raises the line with that job's title.
    const onA = await withTransaction(getDb(), (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: candidateId,
          seat: { kind: "job", jobId: jobA },
          kind: "requirements_unmet",
        },
      ),
    );
    const withElsewhere = viewOf(await runLoader(candidateId, cookie, `?job=${jobB}`)) as {
      job: { declinedElsewhere?: { otherJobTitle: string } };
    };
    expect(withElsewhere.job.declinedElsewhere).toEqual({ otherJobTitle: "Another PM" });

    // Viewing the DECLINED job itself: no elsewhere line (the rail face owns it).
    const onDeclined = viewOf(await runLoader(candidateId, cookie, `?job=${jobA}`)) as {
      job: { declinedElsewhere?: unknown };
    };
    expect(onDeclined.job.declinedElsewhere).toBeUndefined();

    // An active org-wide company_unfit silences the line entirely.
    await withTransaction(getDb(), (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: candidateId,
          seat: { kind: "job", jobId: jobB },
          kind: "company_unfit",
          note: "Company-wide decline",
        },
      ),
    );
    const withCompany = viewOf(await runLoader(candidateId, cookie, `?job=${jobB}`)) as {
      job: { declinedElsewhere?: unknown };
      declines: unknown[];
    };
    expect(withCompany.job.declinedElsewhere).toBeUndefined();
    // The rail face carries both active rows instead.
    expect(withCompany.declines).toHaveLength(2);
    void onA;
  });

  it("includes agreementId with null job fields in the rail without setting declinedElsewhere", async () => {
    const { cookie } = await staffSession();
    const candidateId = await seedCandidate(true);
    const jobB = await seedJob(true, organizationId, "SRE Lead");
    const agreementId = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: candidateId,
          threadId: null,
          origin: "proposal",
          recordedAt: new Date("2026-08-01T00:00:00Z"),
          answer: "proceed",
          answeredAt: new Date("2026-08-01T01:00:00Z"),
        })
        .returning(),
    ).id;
    await withTransaction(getDb(), (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: candidateId,
          seat: { kind: "agreement", agreementId },
          kind: "requirements_unmet",
          note: "Cannot proceed on the agreed terms",
        },
      ),
    );
    const view = viewOf(await runLoader(candidateId, cookie, `?job=${jobB}`)) as {
      job: { declinedElsewhere?: unknown };
      declines: { jobId: string | null; agreementId: string | null; jobTitle: string | null }[];
    };
    // A record on the agreed terms is not another job's suppression (ADR-0229).
    expect(view.job.declinedElsewhere).toBeUndefined();
    expect(view.declines).toMatchObject([
      { jobId: null, agreementId, jobTitle: null, kind: "requirements_unmet" },
    ]);
  });
});

describe("omits reached and already represented declarations from future requests", () => {
  /** One published posting with declared submission materials. */
  async function seedDeclaredJob(
    requirements: Array<{
      kind: "work_history" | "resume" | "portfolio" | "other";
      detail?: string;
      stage: "match" | "scheduling" | "interview_passed";
      necessity: "required" | "optional";
    }>,
  ): Promise<string> {
    return first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "SRE Lead",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "SRE Lead",
            description: "Reliability design.",
            hiringOrganization: { name: "Hiring Company" },
            materialRequirements: requirements,
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
  }

  it("includes only pre-evaluation materialDeclarations and limits autoOpen to eligible cases", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(false);
    // A shelf material whose standing policy delegates interview_passed —
    // the boundary covers ip declarations but not scheduling ones.
    const materialId = first(
      await t.db
        .insert(profileImportSources)
        .values({
          personId,
          kind: "file_document",
          ref: "imports/test/resume.pdf",
          label: "Resume.pdf",
          status: "drafted",
        })
        .returning(),
    ).id;
    await setMaterialDisclosurePolicy(getDb(), {
      personId,
      actorPersonId: personId,
      materialId,
      policy: "on_interview_passed",
    });
    const jobId = await seedDeclaredJob([
      { kind: "resume", stage: "match", necessity: "required" },
      { kind: "portfolio", stage: "scheduling", necessity: "optional" },
      {
        kind: "other",
        detail: "Reference letter",
        stage: "interview_passed",
        necessity: "optional",
      },
    ]);
    // Apply: relationship + reach=match — the match declaration row-izes
    // (beyond the ip boundary), the later stages stay ahead of the pair.
    await openCandidacyForTest(getDb(), { personId, jobId });
    await reachMutualForTest(getDb(), { personId, jobId });
    const view = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      materialRequests: Array<Record<string, unknown>>;
      materialDeclarations: Array<Record<string, unknown>>;
    };
    // The reached match declaration lives in the REQUEST list (stage facet
    // widened onto the room entry), never in the schedule rows.
    expect(view.materialRequests).toHaveLength(1);
    expect(view.materialRequests[0]).toMatchObject({
      origin: "declaration",
      kind: "resume",
      stage: "match",
      status: "open",
    });
    expect(view.materialDeclarations).toEqual([
      { kind: "portfolio", detail: null, stage: "scheduling", autoOpen: false },
      { kind: "other", detail: "Reference letter", stage: "interview_passed", autoOpen: true },
    ]);
  });

  it("includes declinedNote without exposing prohibited database tokens", async () => {
    const { cookie } = await staffSession();
    const personId = await seedCandidate(false);
    const jobId = await seedDeclaredJob([
      { kind: "resume", stage: "match", necessity: "required" },
    ]);
    await openCandidacyForTest(getDb(), { personId, jobId });
    await reachMutualForTest(getDb(), { personId, jobId });
    const [row] = await t.db
      .select({ id: materialRequests.id })
      .from(materialRequests)
      .where(eq(materialRequests.personId, personId));
    if (row === undefined) throw new Error("declaration row missing");
    await declineMaterialRequest(getDb(), {
      requestId: row.id,
      actorPersonId: personId,
      note: "We will pass this time",
    });
    const view = viewOf(await runLoader(personId, cookie, `?job=${jobId}`)) as {
      materialRequests: Array<Record<string, unknown>>;
    };
    expect(view.materialRequests[0]).toMatchObject({
      status: "declined",
      declinedNote: "We will pass this time",
    });
    // The ADR-0137 banned token never travels as a wire property name.
    expect(JSON.stringify(view.materialRequests)).not.toContain('"declineNote"');
  });
});

describe("rejects missing details for other material requests at the field level (D-227)", () => {
  it("returns 400 on detail without writing blank other requests and accepts populated details or other kinds without detail", async () => {
    const staff = await staffSession();
    const personId = await seedCandidate(true);
    const jobId = await seedJob(true);
    // The pair's relationship container — the filing choke's own gate.
    await openCandidacyForTest(t.db, { personId, jobId });
    const other = { _action: "file-material-request", jobId, kind: "other", _panel: "1" };

    for (const body of [other, { ...other, detail: "   " }]) {
      const result = await runAction(personId, staff.cookie, body, `?job=${jobId}`);
      expect(statusOf(result)).toBe(400);
      expect((result as { data: unknown }).data).toEqual({
        error: "Enter the detail.",
        field: "detail",
      });
    }
    expect(await t.db.select().from(materialRequests)).toEqual([]);

    const withDetail = await runAction(
      personId,
      staff.cookie,
      { ...other, detail: "Reference letter" },
      `?job=${jobId}`,
    );
    expect(withDetail).toEqual({ ok: true });
    const resume = await runAction(
      personId,
      staff.cookie,
      { ...other, kind: "resume" },
      `?job=${jobId}`,
    );
    expect(resume).toEqual({ ok: true });
    expect(await t.db.select().from(materialRequests)).toHaveLength(2);
  });
});
