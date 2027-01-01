import { recordPostingCommits } from "../testing/job-posting-commits";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  EMBEDDING_DIMENSIONS,
  getDb,
  getJobPeople,
  notificationDeliveries,
  jobVersions,
  occupations,
  organizations,
  persons,
  transitionRequisition,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { EMBEDDING_MODEL } from "@matchwire/rag";
import {
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
  STRING_SHORT_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { assemblePosting, postingDraft } from "../components/job-posting-editor";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import { checkRewriteRateLimit, rewriteText } from "../rewrite.server";
import { derivedFilledJob } from "../testing/derived-filled-job";
import { loader as suggestionsLoader } from "./api-occupation-suggestions";
import { action, loader } from "./job-brief";
import { loader as roomLoader } from "./job-room";
import { loader as tellLoader } from "./job-tell";

// Exercise the rewrite action for real while mocking only the key-dependent
// LLM seam and Redis-backed rate limiter.
vi.mock("../rewrite.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rewrite.server")>();
  return { ...actual, rewriteText: vi.fn(), checkRewriteRateLimit: vi.fn() };
});
const rewriteTextMock = vi.mocked(rewriteText);
const rateLimitMock = vi.mocked(checkRewriteRateLimit);

vi.mock("@matchwire/rag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/rag")>();
  return {
    ...actual,
    embedTexts: vi.fn(
      async (texts: string[]): Promise<number[][]> => texts.map(() => angleEmbedding(0)),
    ),
  };
});
/** A unit vector at `radians` from the query vector: cos/sin in the first two axes. */
function angleEmbedding(radians: number): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  v[0] = Math.cos(radians);
  v[1] = Math.sin(radians);
  return v;
}
/** One row embedded by the running embedder at cosine `distance` from the query. */
const embeddedAt = (distance: number) => ({
  embedding: angleEmbedding(Math.acos(1 - distance)),
  embeddingModel: EMBEDDING_MODEL,
  embeddingDims: EMBEDDING_DIMENSIONS,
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
/**
 * The occupation numbers the fixtures below store name rows, as every stored number does outside tests (a
 * search hit's row, or the row a typed word becomes): a stored reference is the number alone, so the name a
 * page reads back comes from the row. A typed word's row carries the word in all four columns, so the
 * read-back name is the word whatever the viewer's language.
 */
const TYPED_OCCUPATIONS = [
  { id: "00000000-0000-4000-8000-00000000a001", word: "Site Reliability Engineer" },
  { id: "00000000-0000-4000-8000-00000000a003", word: "Accounting" },
] as const;

beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.insert(occupations).values(
    TYPED_OCCUPATIONS.map(({ id, word }) => ({
      id,
      nameEn: word,
      nameJa: word,
      nameZhHans: word,
      nameZhHant: word,
    })),
  );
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

/** Invite + accept + sign in one staff member; returns their cookie + personId. */
async function staffSession(): Promise<{ cookie: string; personId: string }> {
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
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

type LoaderData = {
  posting: JobPosting;
  version: number;
  publishedAt: string | null;
  organizationName: string;
  people: { owners: { personId: string }[] };
  delegation: { status: string };
  requisitionState: string;
  closed: boolean;
};

async function runLoader(jobId: string, cookie: string): Promise<LoaderData> {
  const request = new Request(`http://localhost/jobs/${jobId}/brief`, { headers: { cookie } });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, params, context } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return result as LoaderData;
}

async function runAction(
  jobId: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/jobs/${jobId}/brief`, {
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

function peopleJson(ownerIds: string[]): string {
  return JSON.stringify({ owners: ownerIds, interviewers: [] });
}

/** A posting carrying fields without editor widgets and a registered occupation. */
const RICH = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE",
  description: "Keep the service reliable",
  occupations: [{ id: "00000000-0000-4000-8000-00000000a001", name: "Site Reliability Engineer" }],
  hiringOrganization: { name: "Harukawa", sameAs: "https://harukawa.example" },
  jobLocation: "JP-13",
  remote: "hybrid",
  visaSponsorship: {
    available: true,
    detail: "Engineer / Specialist in Humanities / International Services",
  },
  relocationSupport: { available: false },
  baseSalary: { currency: "JPY", min: 8_000_000, unit: "YEAR" },
});

/** Meets every statutory publish item without occupations. */
const PUBLISHABLE = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Harukawa" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Tokyo headquarters",
    placeOfWorkChangeScope: "Company-designated locations",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: false },
    workingHours: {
      start: "09:00",
      end: "18:00",
      breakMinutes: 60,
      overtime: false,
      holidays: "Weekends and public holidays",
    },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

describe("/jobs/:jobId/brief save round-trip", () => {
  it("rejects unknown occupation ids with 400 without advancing version", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);
    const result = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify({
        ...loaded.posting,
        occupations: [{ id: "00000000-0000-4000-8000-00000000c0de", name: "Ghost" }],
      }),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(statusOf(result)).toBe(400);
    expect((await runLoader(jobId, cookie)).version).toBe(loaded.version);
  });

  it("returns localized 400 invalid for malformed workingHours.start without advancing version", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);
    const workingHours = loaded.posting.laborConditions?.workingHours;
    if (workingHours === undefined) throw new Error("working hours fixture missing");
    const invalidPosting = {
      ...loaded.posting,
      laborConditions: {
        ...loaded.posting.laborConditions,
        workingHours: { ...workingHours, start: "25:00" },
      },
    };

    const result = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(invalidPosting),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });

    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({
      fieldErrors: [
        {
          path: "laborConditions.workingHours.start",
          message: "This value can't be saved. Check the input.",
        },
      ],
    });
    expect(JSON.stringify(dataOf(result))).not.toContain("Invalid");
    expect((await runLoader(jobId, cookie)).version).toBe(loaded.version);
  });

  it("returns 400 with the numeric title limit without advancing version (ADR-0153)", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);
    const oversized = { ...loaded.posting, title: "a".repeat(STRING_SHORT_MAX_LENGTH + 1) };

    const result = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(oversized),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });

    expect(statusOf(result)).toBe(400);
    // The LENGTH copy, never "required": the write boundary rejects instead
    // of truncating, and the ceiling number reaches the browser response.
    expect(dataOf(result)).toEqual({
      fieldErrors: [
        {
          path: "title",
          message: `Keep this field within ${STRING_SHORT_MAX_LENGTH} characters.`,
        },
      ],
    });
    expect((await runLoader(jobId, cookie)).version).toBe(loaded.version);
  });

  it("round-trips occupation, office range, applicantLocation and USD monthly salary through the loader", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);

    const edited = assemblePosting(loaded.posting, {
      ...postingDraft(loaded.posting),
      occupations: [{ id: "00000000-0000-4000-8000-00000000a003", name: "Accounting" }],
      // Remote-only range projects to the legacy `full` value.
      officeFrequency: { min: "remote_only", max: "remote_only" },
      applicantLocationType: "countries",
      applicantCountries: ["JP"],
      salaryCurrency: "USD",
      salaryUnit: "MONTH",
      salaryMin: "8000",
      salaryMax: "12000",
    });

    const result = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(edited),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(result).toEqual({ ok: true, version: loaded.version + 1 });

    const after = await runLoader(jobId, cookie);
    expect(after.posting.occupations).toEqual([
      { id: "00000000-0000-4000-8000-00000000a003", name: "Accounting" },
    ]);
    // The canonical range and its legacy projection move together.
    expect(after.posting.officeFrequency).toEqual({ min: "remote_only", max: "remote_only" });
    expect(after.posting.remote).toBe("full");
    expect(after.posting.applicantLocation).toEqual({ type: "countries", countries: ["JP"] });
    expect(after.posting.baseSalary).toEqual({
      currency: "USD",
      min: 8_000,
      max: 12_000,
      unit: "MONTH",
    });
  });

  it("saves the contact the editor posts and round-trips it through the loader; clearing the fields removes it", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);

    const stated = assemblePosting(loaded.posting, {
      ...postingDraft(loaded.posting),
      contactPhone: "03-1234-5678",
      contactEmail: "hr@harukawa.example",
      contactNote: "Direct recruiting contact",
    });
    const saved = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(stated),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(saved).toEqual({ ok: true, version: loaded.version + 1 });
    const after = await runLoader(jobId, cookie);
    expect(after.posting.contact).toEqual({
      phone: "03-1234-5678",
      email: "hr@harukawa.example",
      note: "Direct recruiting contact",
    });

    const cleared = assemblePosting(after.posting, {
      ...postingDraft(after.posting),
      contactPhone: "",
      contactEmail: "",
      contactNote: "",
    });
    const clearedResult = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(cleared),
      people: peopleJson([personId]),
      expectedVersion: String(after.version),
    });
    expect(clearedResult).toEqual({ ok: true, version: after.version + 1 });
    expect((await runLoader(jobId, cookie)).posting.contact).toBeUndefined();
  });

  it("returns 400 for missing contact.phone when only a note is supplied without changing version", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);
    const noteOnly = assemblePosting(loaded.posting, {
      ...postingDraft(loaded.posting),
      contactNote: "Recruiter",
    });
    expect(noteOnly.contact).toEqual({ note: "Recruiter" });

    const result = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(noteOnly),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(statusOf(result)).toBe(400);
    // Required copy, never the length copy: the refinement lands on a ruled
    // path and carries its own marker.
    expect(dataOf(result)).toEqual({
      fieldErrors: [{ path: "contact.phone", message: "Please fill in this field." }],
    });
    expect((await runLoader(jobId, cookie)).version).toBe(loaded.version);
  });

  it("an untouched save preserves occupations, visaSponsorship, and legacy remote when officeFrequency is absent", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, RICH);
    const loaded = await runLoader(jobId, cookie);

    // Exactly what the editor's save button submits when nothing was touched.
    const untouched = assemblePosting(loaded.posting, postingDraft(loaded.posting));
    const result = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(untouched),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(result).toEqual({ ok: true, version: loaded.version + 1 });

    const after = await runLoader(jobId, cookie);
    // The organization organization name replaces stored input while `sameAs` survives.
    expect(after.posting).toEqual({
      ...loaded.posting,
      hiringOrganization: { name: "Hiring Company", sameAs: "https://harukawa.example" },
    });
    expect(after.posting.occupations).toEqual(RICH.occupations);
    expect(after.posting.visaSponsorship).toEqual(RICH.visaSponsorship);
    expect(after.posting.remote).toBe("hybrid");
    expect(after.posting.officeFrequency).toBeUndefined();
  });

  it("saves the selected owners when staff edit a job", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);
    const untouched = assemblePosting(loaded.posting, postingDraft(loaded.posting));

    const saved = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(untouched),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(saved).toEqual({ ok: true, version: loaded.version + 1 });
    const people = await getJobPeople(getDb(), { organizationId }, jobId);
    expect(people.owners.map((owner) => owner.personId)).toEqual([personId]);
  });

  it("rolls back a failed publication and accepts the same edit at its original version", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const form = {
      intent: "publish",
      _panel: "1",
      posting: JSON.stringify({ ...PUBLISHABLE, title: "Accountant", skills: ["Excel"] }),
      expectedVersion: "1",
      people: peopleJson([personId]),
      assigneeOnly: "true",
    };
    const submit = () => runAction(jobId, cookie, form);
    const { calls } = await recordPostingCommits();
    const notifications = () =>
      t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.kind, "job_published"));
    await t.db.execute(
      sql`ALTER TABLE job_skill_terms ADD CONSTRAINT stop_publish CHECK (false) NOT VALID`,
    );
    try {
      await expect(submit()).rejects.toMatchObject({
        cause: { message: expect.stringContaining("stop_publish") },
      });
    } finally {
      await t.db.execute(sql`ALTER TABLE job_skill_terms DROP CONSTRAINT stop_publish`);
    }

    expect(await runLoader(jobId, cookie)).toMatchObject({
      version: 1,
      posting: { title: PUBLISHABLE.title },
      people: { owners: [] },
      assigneeOnly: false,
      publishedAt: null,
    });
    expect(calls).toEqual([]);
    expect(await notifications()).toEqual([]);

    expect(await submit()).toEqual({ ok: true, published: true });
    expect(await runLoader(jobId, cookie)).toMatchObject({
      version: 2,
      posting: { title: "Accountant" },
      people: { owners: [{ personId }] },
      assigneeOnly: true,
      publishedAt: expect.any(String),
    });
    expect(calls).toMatchObject([{ event: "published", jobId, personId }]);
    expect(await notifications()).toMatchObject([{ subjectRef: jobId }]);
    expect(statusOf(await submit())).toBe(409);
  });

  it("keeps the draft when publication needs more conditions or a different owner", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const form = {
      intent: "publish",
      posting: JSON.stringify({ ...PUBLISHABLE, title: "New title", laborConditions: undefined }),
      expectedVersion: "1",
      people: peopleJson([personId]),
    };
    const result = await runAction(jobId, cookie, form);
    expect(statusOf(result)).toBe(422);
    expect(dataOf(result)).toMatchObject({
      unmetItems: expect.arrayContaining([expect.any(String)]),
    });
    expect(await runLoader(jobId, cookie)).toMatchObject({
      version: 2,
      posting: { title: "New title" },
      publishedAt: null,
    });
    const refused = await runAction(jobId, cookie, {
      ...form,
      expectedVersion: "2",
      people: peopleJson([inviterId]),
      posting: JSON.stringify(PUBLISHABLE),
    });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toMatchObject({ peopleError: expect.any(String) });
    expect(await runLoader(jobId, cookie)).toMatchObject({ version: 3, publishedAt: null });
  });

  it("publishes and republishes at once — publication is the delegation", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);
    const untouched = assemblePosting(loaded.posting, postingDraft(loaded.posting));

    const { calls, prepared } = await recordPostingCommits();
    const published = await runAction(jobId, cookie, {
      intent: "publish",
      posting: JSON.stringify(untouched),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(published).toBeInstanceOf(Response);
    expect((published as Response).status).toBe(302);
    expect((published as Response).headers.get("location")).toBe(`/jobs/${jobId}`);

    const after = await runLoader(jobId, cookie);
    expect(after.publishedAt).not.toBeNull();

    // Unpublish and republish take effect at once too.
    const unpublished = await runAction(jobId, cookie, {
      intent: "unpublish",
      expectedVersion: String(after.version),
    });
    expect((unpublished as Response).status).toBe(302);
    const republished = await runAction(jobId, cookie, {
      intent: "publish",
      posting: JSON.stringify(untouched),
      people: peopleJson([personId]),
      expectedVersion: String(after.version),
    });
    expect((republished as Response).status).toBe(302);
    expect(calls).toMatchObject(
      [1, 2].map(() => ({ event: "published", jobId, organizationId, personId, source: "ui" })),
    );
    expect(calls[1]?.operation).toBe(prepared.get(personId));
    expect(calls[0]?.operation).not.toBe(calls[1]?.operation);
    expect((await runLoader(jobId, cookie)).publishedAt).not.toBeNull();
  });

  it("unpublishes through panel JSON without redirect and still returns 409 for stale versions", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);
    const untouched = assemblePosting(loaded.posting, postingDraft(loaded.posting));
    const published = await runAction(jobId, cookie, {
      intent: "publish",
      posting: JSON.stringify(untouched),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect((published as Response).status).toBe(302);
    const after = await runLoader(jobId, cookie);
    expect(after.publishedAt).not.toBeNull();

    // A stale expectedVersion stays the typed 409 under the marker — the
    // refusal legs never fork.
    const conflicted = await runAction(jobId, cookie, {
      intent: "unpublish",
      expectedVersion: String(after.version + 1),
      _panel: "1",
    });
    expect(statusOf(conflicted)).toBe(409);
    expect(dataOf(conflicted)).toEqual({
      error: "This job posting was changed somewhere else. Reload the page and try again.",
    });
    expect((await runLoader(jobId, cookie)).publishedAt).not.toBeNull();

    // The marked leg answers JSON; the job is unpublished and the posting
    // version stands still — the editor's expectedVersion stays honest.
    const result = await runAction(jobId, cookie, {
      intent: "unpublish",
      expectedVersion: String(after.version),
      _panel: "1",
    });
    expect(result).toEqual({ ok: true });
    const closedView = await runLoader(jobId, cookie);
    expect(closedView.publishedAt).toBeNull();
    expect(closedView.version).toBe(after.version);
  });

  it("saves only the accepted occupation id from title suggestions without retaining others", async () => {
    const SRE_URI = "http://data.europa.eu/esco/occupation/test-sre";
    const SWE_URI = "http://data.europa.eu/esco/occupation/test-swe";
    await upsertOccupationVocabulary(t.db, {
      entries: [
        {
          escoUri: SRE_URI,
          names: {
            en: "site reliability engineer",
            ja: "サイト信頼性エンジニア",
            zhHans: "site reliability engineer",
            zhHant: "site reliability engineer",
          },
        },
        {
          escoUri: SWE_URI,
          names: {
            en: "software engineer",
            ja: "ソフトウェアエンジニア",
            zhHans: "software engineer",
            zhHant: "software engineer",
          },
        },
      ],
    });
    // Both rows sit near the title's vector (controlled distances): the
    // meaning-based read offers both, and the staff presses one.
    const idOf = async (escoUri: string) =>
      first(
        await t.db
          .select({ id: occupations.id })
          .from(occupations)
          .where(eq(occupations.escoUri, escoUri)),
      ).id;
    await t.db.update(occupations).set(embeddedAt(0.1)).where(eq(occupations.escoUri, SRE_URI));
    await t.db.update(occupations).set(embeddedAt(0.2)).where(eq(occupations.escoUri, SWE_URI));
    const sreId = await idOf(SRE_URI);
    const sweId = await idOf(SWE_URI);
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting(
      { organizationId },
      { ...PUBLISHABLE, title: "SRE specialist" },
    );
    const loaded = await runLoader(jobId, cookie);
    // No occupation yet: the brief's nudge condition holds (AC-8).
    expect(loaded.posting.occupations).toBeUndefined();

    // The title's candidates, read the way the editor reads them (staff session, ja).
    const request = new Request(
      `http://localhost/api/occupation-suggestions?title=${encodeURIComponent(loaded.posting.title)}`,
      { headers: { cookie: `${cookie}; mw_locale=ja` } },
    );
    const context = new RouterContextProvider();
    let suggested: { hits: Array<{ id: string; name: string; exact: boolean }> } | undefined;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      suggested = (await suggestionsLoader({
        request,
        params: {},
        context,
      } as unknown as Parameters<typeof suggestionsLoader>[0])) as typeof suggested;
      return new Response(null);
    });
    const hits = suggested?.hits ?? [];
    expect(hits.map((hit) => hit.id)).toContain(sreId);
    expect(hits.map((hit) => hit.id)).toContain(sweId);
    const approved = hits.find((hit) => hit.id === sreId);
    if (approved === undefined) throw new Error("unreachable");

    // Save with exactly the one pressed candidate — the reference alone, never the hit's `exact`.
    const edited = assemblePosting(loaded.posting, {
      ...postingDraft(loaded.posting),
      occupations: [{ id: approved.id, name: approved.name }],
    });
    const result = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(edited),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(result).toEqual({ ok: true, version: loaded.version + 1 });

    // The stored reference is the number alone (the ja label the editor
    // sent is not kept); the loader shows the viewer's own column (D-119) —
    // ja reads the ja name, an en viewer of the same posting reads the en column.
    const after = await runLoader(jobId, `${cookie}; mw_locale=ja`);
    expect(after.posting.occupations).toEqual([
      { id: approved.id, name: "サイト信頼性エンジニア" },
    ]);
    const asEnglish = await runLoader(jobId, `${cookie}; mw_locale=en`);
    expect(asEnglish.posting.occupations).toEqual([
      { id: approved.id, name: "site reliability engineer" },
    ]);
    // The unpressed candidate is in no version of the posting.
    const versions = await t.db.select().from(jobVersions).where(eq(jobVersions.jobId, jobId));
    expect(versions).toHaveLength(2);
    for (const row of versions) expect(JSON.stringify(row.posting)).not.toContain(sweId);
  });
});

/**
 * `_action=rewrite-field` requires full staff and runs before posting verbs;
 * it returns rewritten text without changing the posting document or version.
 */
describe("_action=rewrite-field", () => {
  beforeEach(() => {
    rewriteTextMock.mockReset();
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue(true);
  });

  it("beautify success on job.description: { ok, text } and the posting version stays put", async () => {
    const { cookie } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const before = await runLoader(jobId, cookie);
    rewriteTextMock.mockResolvedValue({ kind: "rewritten", text: "Polished duties" });
    const result = await runAction(jobId, cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "job.description",
      text: "Original duties",
    });
    expect(result).toEqual({ ok: true, text: "Polished duties" });
    expect(rewriteTextMock.mock.calls[0]?.[0]).toMatchObject({
      kind: "beautify",
      field: "job.description",
    });
    // Rewrite alone persists neither text nor version.
    const after = await runLoader(jobId, cookie);
    expect(after.version).toBe(before.version);
    expect(after.posting.description).toBe(PUBLISHABLE.description);
  });
});

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;

/** Run another job route's loader under the same middleware (the tell int-test hand). */
async function runOtherLoader(
  fn: (args: never) => Promise<unknown>,
  url: string,
  jobId: string,
  cookie: string,
): Promise<unknown> {
  const request = new Request(url, { headers: { cookie, "accept-language": "en" } });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await fn({ request, params, context } as never);
    return new Response(null);
  });
  return result;
}

/**
 * Brief, room, tell, and the DB choke share one requisition-state model. Open
 * jobs remain editable before publication; filled or closed jobs refuse edits
 * on every surface.
 */
describe("closed and filled restrictions across three views", () => {
  it("loader: filled/closed seat → closed=true (state carried); open and implicit seats → false", async () => {
    const { cookie } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);

    // Implicit seat (no requisition row) = open (ADR-0089).
    const before = await runLoader(jobId, cookie);
    expect(before.closed).toBe(false);
    expect(before.requisitionState).toBe("open");

    await transitionRequisition(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId, to: "closed" },
    );
    const closed = await runLoader(jobId, cookie);
    expect(closed.closed).toBe(true);
    expect(closed.requisitionState).toBe("closed");

    const { jobId: filledJobId } = await createPosting({ organizationId }, PUBLISHABLE);
    await transitionRequisition(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId: filledJobId, to: "filled" },
    );
    const filled = await runLoader(filledJobId, cookie);
    expect(filled.closed).toBe(true);
    expect(filled.requisitionState).toBe("filled");
  });

  it("keeps the same unpublished saved job editable in brief, room and tell", async () => {
    const { cookie } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE); // saved, NOT published

    const brief = await runLoader(jobId, cookie);
    expect(brief.publishedAt).toBeNull();
    expect(brief.closed).toBe(false); // Brief retains its tell navigation.

    const room = (await runOtherLoader(
      roomLoader as (args: never) => Promise<unknown>,
      `http://localhost/jobs/${jobId}`,
      jobId,
      cookie,
    )) as { requisitionState: string };
    expect(room.requisitionState).toBe("open"); // Room rail retains its tell action.

    const tell = (await runOtherLoader(
      tellLoader as (args: never) => Promise<unknown>,
      `http://localhost/jobs/${jobId}/tell`,
      jobId,
      cookie,
    )) as { closed: boolean };
    expect(tell.closed).toBe(false); // Tell retains its editable form.
  });

  it("rejects direct save and publish on closed jobs with 409 and no writes", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
    const loaded = await runLoader(jobId, cookie);
    const untouched = assemblePosting(loaded.posting, postingDraft(loaded.posting));

    await transitionRequisition(
      getDb(),
      { organizationId },
      { side: "staff", personId: null },
      { jobId, to: "closed" },
    );

    const saved = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(untouched),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(statusOf(saved)).toBe(409);
    expect(dataOf(saved)).toEqual({ error: "A closed job's posting content cannot be edited." });

    const published = await runAction(jobId, cookie, {
      intent: "publish",
      posting: JSON.stringify(untouched),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(statusOf(published)).toBe(409);

    // Zero write: version unmoved, still a draft.
    const after = await runLoader(jobId, cookie);
    expect(after.version).toBe(loaded.version);
    expect(after.publishedAt).toBeNull();
  });

  it("rejects saves with 409 after unpublishing a filled job", async () => {
    const { cookie, personId } = await staffSession();
    const jobId = await derivedFilledJob(organizationId);

    // The loader exposes the shared derived closed state to the read-only surface.
    const loaded = await runLoader(jobId, cookie);
    expect(loaded.closed).toBe(true);
    expect(loaded.requisitionState).toBe("filled");

    // A direct POST cannot bypass the UI branch; the authoritative choke maps
    // its derived-closed refusal to 409.
    const untouched = assemblePosting(loaded.posting, postingDraft(loaded.posting));
    const saved = await runAction(jobId, cookie, {
      intent: "save",
      posting: JSON.stringify(untouched),
      people: peopleJson([personId]),
      expectedVersion: String(loaded.version),
    });
    expect(statusOf(saved)).toBe(409);
    const after = await runLoader(jobId, cookie);
    expect(after.version).toBe(loaded.version);
  });
});
