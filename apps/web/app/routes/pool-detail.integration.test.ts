import { randomUUID } from "node:crypto";
import {
  addTalentPoolMember,
  closeDb,
  createStaffInvitation,
  disclosureEvents,
  getDb,
  impressions,
  interests,
  jobs,
  openThread,
  organizations,
  persons,
  requestEvaluation,
  saveEvaluationRequestItem,
  saveCandidateEvaluation,
  saveTalentPool,
  talentPoolMembers,
} from "@matchwire/db";
import {
  OPEN_THREAD_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import {
  createTestDb,
  first,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { loadEvaluation } from "../evaluations.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loadPoolDetail } from "../pools.server";
import { loader as candidateDetailLoader } from "./candidate-detail";
import { action, loader } from "./pool-detail";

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

/** Invite + accept + sign in one full staff member; returns their cookie + personId. */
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

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
}

/**
 * Pool adds accept only a candidate who surfaced to the organization, so the
 * seed surfaces the candidate first (one released match card), then adds
 * through the choke.
 */
async function addSurfacedMember(
  db: Parameters<typeof addTalentPoolMember>[0],
  context: { organizationId: string },
  input: Parameters<typeof addTalentPoolMember>[2],
) {
  await surfaceForTest(t.db, { organizationId: context.organizationId, personId: input.personId });
  return await addTalentPoolMember(db, context, input);
}

async function runAction(
  cookie: string,
  poolId: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/pools/${poolId}`, {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  const params = { poolId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, context, params } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

/** Run the loader as the router would (real i18next middleware, in English). */
async function runLoader(cookie: string, poolId: string, query = ""): Promise<unknown> {
  const request = new Request(`http://localhost/pools/${poolId}${query}`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { poolId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, context, params } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return result;
}

/** The panel's fetcher read: the candidate room loader, as the router runs it. */
async function runCandidateLoader(cookie: string, personId: string): Promise<unknown> {
  const request = new Request(`http://localhost/candidates/${personId}`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { personId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await candidateDetailLoader({
      request,
      context,
      params,
    } as unknown as Parameters<typeof candidateDetailLoader>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const errorOf = (result: unknown): unknown =>
  (result as { data?: { error?: unknown } }).data?.error;

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const memberRows = async (poolId: string) =>
  await t.db.select().from(talentPoolMembers).where(eq(talentPoolMembers.poolId, poolId));

describe("remove-member → undo round-trip", () => {
  it("member card carries every desired-salary row in order, so a multi-currency member reaches the join", async () => {
    const { personId: viewerId } = await staffSession();
    const member = first(
      await t.db
        .insert(persons)
        .values({
          name: "Candidate C",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Candidate C" },
            desiredSalaries: [
              { currency: "JPY", min: 8_000_000, max: 10_000_000, unit: "YEAR" },
              { currency: "USD", min: 90_000, unit: "YEAR" },
            ],
          },
        })
        .returning(),
    );
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "Multiple currencies" },
    );
    await addSurfacedMember(
      t.db,
      { organizationId },
      { poolId: pool.id, personId: member.id, source: "manual" },
    );

    const detail = await loadPoolDetail(
      { organizationId },
      { poolId: pool.id, viewerPersonId: viewerId },
    );
    if (detail === null || "refused" in detail) throw new Error("expected detail");
    // The surface hands the view every row: the label the member list renders is a join over
    // this list, so a member with two currencies reaches the join rather than a single label.
    expect(detail.members[0]?.card.desiredSalaries).toEqual([
      { currency: "JPY", min: 8_000_000, max: 10_000_000, unit: "YEAR" },
      { currency: "USD", min: 90_000, unit: "YEAR" },
    ]);
  });

  it("remove-member answers the fetcher with the removed payload (no redirect) and deletes the row", async () => {
    const { cookie } = await staffSession();
    const member = await seedPerson("Candidate A");
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "ML infrastructure" },
    );
    await addSurfacedMember(
      t.db,
      { organizationId },
      { poolId: pool.id, personId: member.id, source: "manual" },
    );

    const result = await runAction(cookie, pool.id, {
      _action: "remove-member",
      personId: member.id,
      name: "Candidate A",
    });
    expect(result).toEqual({
      ok: true,
      removed: { personId: member.id, name: "Candidate A" },
    });
    expect(await memberRows(pool.id)).toHaveLength(0);
  });

  it("undo-remove-member re-adds through the choke — the restored row is manual", async () => {
    const { cookie, personId: viewerId } = await staffSession();
    const member = await seedPerson("Candidate B");
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "ML infrastructure" },
    );
    await addSurfacedMember(
      t.db,
      { organizationId },
      { poolId: pool.id, personId: member.id, source: "manual" },
    );
    await runAction(cookie, pool.id, {
      _action: "remove-member",
      personId: member.id,
      name: "Candidate B",
    });
    expect(await memberRows(pool.id)).toHaveLength(0);

    const result = await runAction(cookie, pool.id, {
      _action: "undo-remove-member",
      personId: member.id,
    });
    expect(result).toEqual({ ok: true, restored: true });
    const rows = await memberRows(pool.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe("manual");

    // The surface reads the restored row back with the one provenance.
    const detail = await loadPoolDetail(
      { organizationId },
      { poolId: pool.id, viewerPersonId: viewerId },
    );
    if (detail === null || "refused" in detail) throw new Error("expected detail");
    expect(detail.members.map((entry) => [entry.personId, entry.source])).toEqual([
      [member.id, "manual"],
    ]);
  });

  it("typed refusals are 400 form errors (error-toast material), never unhandled 500", async () => {
    const { cookie } = await staffSession();
    const member = await seedPerson("Candidate E");

    const removeResult = await runAction(cookie, randomUUID(), {
      _action: "remove-member",
      personId: member.id,
      name: "Candidate E",
    });
    expect(statusOf(removeResult)).toBe(400);
    expect(typeof errorOf(removeResult)).toBe("string");

    const undoResult = await runAction(cookie, randomUUID(), {
      _action: "undo-remove-member",
      personId: member.id,
      source: "manual",
    });
    expect(statusOf(undoResult)).toBe(400);
    expect(typeof errorOf(undoResult)).toBe("string");
  });

  it("evaluate-grade keeps its redirect behavior (regression)", async () => {
    const { cookie } = await staffSession();
    const member = await seedPerson("Candidate F");
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "ML infrastructure" },
    );
    await addSurfacedMember(
      t.db,
      { organizationId },
      { poolId: pool.id, personId: member.id, source: "manual" },
    );

    const thrown = await thrownBy(() =>
      runAction(cookie, pool.id, {
        _action: "evaluate-grade",
        personId: member.id,
        filter: "all",
        grade: "A",
      }),
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe(`/pools/${pool.id}`);
  });

  it("returns {ok:true} JSON for evaluate-grade with _panel=1 and retains typed 400 responses", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const member = await seedPerson("Candidate P");
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "ML infrastructure" },
    );
    await addSurfacedMember(
      t.db,
      { organizationId },
      { poolId: pool.id, personId: member.id, source: "manual" },
    );

    const result = await runAction(cookie, pool.id, {
      _action: "evaluate-grade",
      personId: member.id,
      grade: "A",
      _panel: "1",
    });
    expect(result).toEqual({ ok: true });
    const saved = await loadEvaluation({ organizationId }, { personId: staffId }, member.id);
    expect(saved?.grade).toBe("A");

    // A forged grade stays the zero-write typed 400 under the marker too.
    const refused = await runAction(cookie, pool.id, {
      _action: "evaluate-grade",
      personId: member.id,
      grade: "Z",
      _panel: "1",
    });
    expect(statusOf(refused)).toBe(400);
    expect(typeof errorOf(refused)).toBe("string");
    expect(
      (await loadEvaluation({ organizationId }, { personId: staffId }, member.id))?.grade,
    ).toBe("A");
  });
});

describe("loader projection of openRequests", () => {
  it("lists only open requests, removes evaluated ones and keeps one impression per displayed member", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const memberA = await seedPerson("Candidate G");
    const memberB = await seedPerson("Candidate H");
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "ML infrastructure" },
    );
    for (const member of [memberA, memberB]) {
      await addSurfacedMember(
        t.db,
        { organizationId },
        { poolId: pool.id, personId: member.id, source: "manual" },
      );
    }
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: "SRE Lead",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "SRE Lead",
            description: "Reliability design.",
            hiringOrganization: { name: "Hiring Company" },
          },
        })
        .returning(),
    );
    const { request } = await requestEvaluation(
      getDb(),
      { organizationId },
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: staffId,
        evaluatorPersonId: staffId,
        personIds: [memberA.id],
      },
    );

    const data = (await runLoader(cookie, pool.id)) as {
      openRequests: Record<
        string,
        { requestId: string; evaluatorPersonId: string; createdAt: string }
      >;
    };
    expect(data.openRequests[memberA.id]).toMatchObject({
      requestId: request.id,
      evaluatorPersonId: staffId,
    });
    expect(typeof data.openRequests[memberA.id]?.createdAt).toBe("string");
    // No open request for B — the fact stays per-person.
    expect(data.openRequests[memberB.id]).toBeUndefined();
    // Exposure discipline unchanged (ADR-0072): the loader logged exactly
    // one impression per SHOWN member — the open-request read added none.
    expect((await t.db.select().from(impressions)).length).toBe(2);

    // Consumption: the evaluator saving the item clears the fact on the next load.
    await saveEvaluationRequestItem(
      getDb(),
      { organizationId },
      {
        requestId: request.id,
        personId: memberA.id,
        actorPersonId: staffId,
        grade: "A",
        aspectAnswers: [],
        note: "",
      },
    );
    const after = (await runLoader(cookie, pool.id)) as {
      openRequests: Record<string, unknown>;
    };
    expect(after.openRequests).toEqual({});
  });
});

describe("member pages", () => {
  it("clamps to the last matching page before loading the rows and badges", async () => {
    const { cookie } = await staffSession();
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "Large pool" },
    );
    const read = (query: string) => runLoader(cookie, pool.id, query);
    expect(await read("?page=3")).toMatchObject({ page: 1, total: 0, members: [] });
    const members = await t.db
      .insert(persons)
      .values(
        Array.from({ length: 51 }, (_, i) => ({
          name: `Member ${i}`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: `Member ${i}` } },
        })),
      )
      .returning();
    const oldest = first(members);
    const add = async (people: typeof members) =>
      t.db.insert(talentPoolMembers).values(
        people.map(({ id }) => ({
          organizationId,
          poolId: pool.id,
          personId: id,
          source: "manual" as const,
        })),
      );
    await add(members.slice(0, 50));
    expect(await read("?page=2")).toMatchObject({ page: 1, pageSize: 50, total: 50 });
    await add(members.slice(50));
    // In a batch all creation times tie. Give one member an earlier timestamp.
    await t.db
      .update(talentPoolMembers)
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where(eq(talentPoolMembers.personId, oldest.id));
    await surfaceForTest(t.db, { organizationId, personId: oldest.id });
    await saveCandidateEvaluation(
      t.db,
      { organizationId },
      { personId: null },
      { personId: oldest.id, grade: "A" },
    );
    for (const query of ["", "?page=-1", "?page=invalid"]) {
      const data = await read(query);
      expect(data).toMatchObject({ page: 1, total: 51, evaluations: {} });
      expect(data).toHaveProperty("members.length", 50);
    }
    expect(await read("?filter=unknown&page=999")).toMatchObject({
      page: 2,
      total: 51,
      filter: "all",
      members: [{ personId: oldest.id }],
      evaluations: { [oldest.id]: { grade: "A" } },
    });
    expect(await read("?filter=evaluated&page=2")).toMatchObject({
      page: 1,
      total: 1,
      members: [{ personId: oldest.id }],
    });
  });

  it("hides other organizations' pools and redirects a stale session to sign-in", async () => {
    const { cookie, personId } = await staffSession();
    const other = first(
      await t.db.insert(organizations).values({ name: "Another company" }).returning(),
    );
    const pool = await saveTalentPool(
      t.db,
      { organizationId: other.id },
      { personId: null },
      { name: "Other pool" },
    );
    const visit = () => runLoader(cookie, pool.id, "?page=2");
    expect(statusOf(await thrownBy(visit))).toBe(404);
    await t.db.delete(persons).where(eq(persons.id, personId));
    const response = (await thrownBy(visit)) as Response;
    expect(response.headers.get("location")).toMatch(/^\/org\/signin/);
  });
});

describe("matches counts to results for all six filters", () => {
  it("every option count equals its applied result rows, and unknown filters fold to all", async () => {
    const { cookie, personId: staffId } = await staffSession();
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "Status pool" },
    );
    const considering = await seedPerson("Considering Person");
    const contacted = await seedPerson("Contact Person");
    const graded = await seedPerson("Evaluated Person");
    for (const person of [considering, contacted, graded]) {
      await addSurfacedMember(
        t.db,
        { organizationId },
        { poolId: pool.id, personId: person.id, source: "manual" },
      );
    }
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "SRE",
            description: "Keep it running.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    // considering: the employer side folds to interested; no contact yet.
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: new Date(),
      actorToken: randomUUID(),
      direction: "job_to_person",
      personToken: considering.subjectToken,
      jobId,
      kind: "offered",
    });
    // in_contact: a candidate-role, job-subject thread participation.
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: contacted.id, role: "candidate" },
        { personId: staffId, role: "employer" },
      ],
    });
    // evaluated: a graded evaluation through the single writer.
    await saveCandidateEvaluation(
      t.db,
      { organizationId },
      { personId: null },
      {
        personId: graded.id,
        grade: "A",
      },
    );

    type Result = {
      members: { personId: string }[];
      filterCounts: Record<string, number>;
      filter: string;
    };
    const all = (await runLoader(cookie, pool.id)) as Result;
    expect(all.filterCounts).toEqual({
      all: 3,
      unevaluated: 2,
      evaluated: 1,
      considering: 1,
      in_contact: 1,
      decision_pending: 0,
    });
    for (const [filter, count] of Object.entries(all.filterCounts)) {
      const result = (await runLoader(cookie, pool.id, `?filter=${filter}`)) as Result;
      expect(result.members).toHaveLength(count);
      expect(result).toMatchObject({ total: count });
    }
    const consideringOnly = (await runLoader(cookie, pool.id, "?filter=considering")) as Result;
    expect(consideringOnly.members.map((member) => member.personId)).toEqual([considering.id]);
    const contactedOnly = (await runLoader(cookie, pool.id, "?filter=in_contact")) as Result;
    expect(contactedOnly.members.map((member) => member.personId)).toEqual([contacted.id]);
    // Unknown values fold to `all` — old URLs keep working.
    const unknown = (await runLoader(cookie, pool.id, "?filter=scouted")) as Result;
    expect(unknown.filter).toBe("all");
    expect(unknown.members).toHaveLength(3);
  });
});

describe("quick grade keeps the in-progress selection", () => {
  it("round-trips the sanitized ?selected= into the redirect and drops garbage", async () => {
    const { cookie } = await staffSession();
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "Keep selection pool" },
    );
    const alpha = await seedPerson("Candidate A");
    const beta = await seedPerson("Candidate B");
    for (const person of [alpha, beta]) {
      await addSurfacedMember(
        t.db,
        { organizationId },
        { poolId: pool.id, personId: person.id, source: "manual" },
      );
    }
    const form = new FormData();
    form.set("_action", "evaluate-grade");
    form.set("personId", alpha.id);
    form.set("grade", "A");
    form.set("filter", "unevaluated");
    form.set("page", "2");
    form.append("selected", alpha.id);
    form.append("selected", alpha.id);
    form.append("selected", beta.id);
    form.append("selected", "garbage-not-a-uuid");
    const request = new Request(`http://localhost/pools/${pool.id}`, {
      method: "POST",
      body: form,
      headers: { cookie },
    });
    const context = new RouterContextProvider();
    const params = { poolId: pool.id };
    const thrown = await thrownBy(async () => {
      await i18nextMiddleware({ request, context, params } as never, async () => {
        await action({ request, context, params } as unknown as Parameters<typeof action>[0]);
        return new Response(null);
      });
    });
    const response = thrown as Response;
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost");
    expect(location.pathname).toBe(`/pools/${pool.id}`);
    expect(location.searchParams.get("page")).toBe("2");
    expect(location.searchParams.get("filter")).toBe("unevaluated");
    expect(location.searchParams.getAll("selected").sort()).toEqual([alpha.id, beta.id].sort());
  });
});

describe("member-row progress chips ride the loader", () => {
  it("progressChips carries the most advanced derived state for shown members only", async () => {
    const { cookie } = await staffSession();
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "Chip wiring pool" },
    );
    const considering = await seedPerson("Chip Consider");
    const quiet = await seedPerson("Chip Watch");
    for (const person of [considering, quiet]) {
      await addSurfacedMember(
        t.db,
        { organizationId },
        { poolId: pool.id, personId: person.id, source: "manual" },
      );
    }
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Chip SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Chip SRE",
            description: "Keep it running.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: new Date(),
      actorToken: randomUUID(),
      direction: "job_to_person",
      personToken: considering.subjectToken,
      jobId,
      kind: "offered",
    });

    const result = (await runLoader(cookie, pool.id)) as {
      progressChips: Record<string, string>;
    };
    expect(result.progressChips[considering.id]).toBe("considering");
    expect(result.progressChips[quiet.id]).toBeUndefined();
  });
});

describe("exposure during panel navigation", () => {
  it("preserves impressions and disclosure_events when prefetching both adjacent panels", async () => {
    const { cookie } = await staffSession();
    const memberA = await seedPerson("Prefetch A");
    const memberB = await seedPerson("Prefetch B");
    const memberC = await seedPerson("Prefetch C");
    const pool = await saveTalentPool(
      t.db,
      { organizationId },
      { personId: null },
      { name: "Prefetch pool" },
    );
    for (const member of [memberA, memberB, memberC]) {
      await addSurfacedMember(
        t.db,
        { organizationId },
        { poolId: pool.id, personId: member.id, source: "manual" },
      );
    }

    await runLoader(cookie, pool.id);
    const shownCount = (await t.db.select().from(impressions)).length;
    expect(shownCount).toBe(3);
    const disclosureBefore = await t.db.select().from(disclosureEvents);

    // The walk with the panel's prefetch pattern: each step warms its
    // neighbors (next→prev) and post-write revalidation repeats held keys —
    // the detail read stays record-free under every extra read.
    await runCandidateLoader(cookie, memberA.id);
    await runCandidateLoader(cookie, memberB.id);
    await runCandidateLoader(cookie, memberC.id);
    await runCandidateLoader(cookie, memberA.id);
    await runCandidateLoader(cookie, memberB.id);
    await runCandidateLoader(cookie, memberC.id);

    expect((await t.db.select().from(impressions)).length).toBe(shownCount);
    expect(await t.db.select().from(disclosureEvents)).toEqual(disclosureBefore);
  });
});
