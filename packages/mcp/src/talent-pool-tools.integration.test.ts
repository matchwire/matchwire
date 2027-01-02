import { randomUUID } from "node:crypto";
import {
  addToWatchlist,
  recordInterest,
  talentPools,
  matchCards,
  candidateEvaluations,
  evaluationRequestItems,
  evaluationRequests,
  impressions,
  interests,
  jobs,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  persons,
  requestEvaluation,
  saveEvaluationRequestItem,
  saveJobPeople,
  saveTalentPool,
  setJobAssigneeOnly,
  talentPoolMembers,
} from "@matchwire/db";
import {
  createTestDb,
  seedJob as seedTestJob,
  first,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  candidateEvaluationSchema,
  type CandidateProfile,
  anonymousHandleOf,
  CANDIDATE_PROFILE_VERSION,
  talentPoolEntrySchema,
  talentPoolMemberEntrySchema,
  OPEN_THREAD_INPUT_VERSION,
  personItemEvaluationSchema,
  type ViewerContext,
  WATCHLIST_POOL_NAME,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  addTalentPoolMemberTool,
  getCandidateEvaluationTool,
  listTalentPoolMembersTool,
  listTalentPoolsTool,
  removeTalentPoolMemberTool,
  saveCandidateEvaluationTool,
} from "./talent-pool-tools";
import { listMatchedCandidatesTool } from "./matched-candidate-tools";
import { listJobInterestsTool } from "./interest-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * These six tools use the same database operations as the web app.
 * The credential authorizes the three writes (ADR-0105). The database
 * still enforces the limits on which candidates staff can see.
 */

const POOL_TOOLS = [
  listTalentPoolsTool,
  listTalentPoolMembersTool,
  addTalentPoolMemberTool,
  removeTalentPoolMemberTool,
  getCandidateEvaluationTool,
  saveCandidateEvaluationTool,
];

const resume = (name: string, overrides: Partial<CandidateProfile> = {}): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
  ...overrides,
});

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let otherOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "pool organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: randomUUID() };
});

/** A person the organization met (a released match card on a job open to every staff member). */
async function seedPerson(name: string, overrides: Partial<CandidateProfile> = {}) {
  const person = await seedStranger(name, overrides);
  await surfaceForTest(t.db, { organizationId, personId: person.id });
  return person;
}

/** A person with no record at the organization. */
async function seedStranger(name: string, overrides: Partial<CandidateProfile> = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume(name, overrides) })
      .returning(),
  );
}

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
    ...overrides,
  };
}

async function connectedClient(ctx: ToolContext = context()) {
  return await connectTools(POOL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

const poolsOf = (result: ToolCallResult) =>
  z.object({ pools: z.array(talentPoolEntrySchema) }).parse(result.structuredContent).pools;

const membersOf = (result: ToolCallResult) =>
  z.object({ members: z.array(talentPoolMemberEntrySchema) }).parse(result.structuredContent)
    .members;

async function sideSignals() {
  return {
    deliveries: (await t.db.select().from(notificationDeliveries)).length,
    interests: (await t.db.select().from(interests)).length,
  };
}

const candidateOperations = [
  "get_candidate_evaluation",
  "save_candidate_evaluation",
  "add_talent_pool_member",
];
it("uses anonymous matches and applications before any pool exists and rechecks access after reassignment", async () => {
  const member = await seedStranger("Reader");
  const other = await seedStranger("Owner");
  // A match card stands only while the person's intentions keep them in matching.
  const matched = await seedStranger("Match", { mobility: "actively_looking" });
  const applicant = await seedStranger("Applicant");
  await t.db
    .insert(orgMemberships)
    .values(
      [member, other].map((p) => ({ organizationId, personId: p.id, role: "member" as const })),
    );
  const jobId = await seedTestJob(t.db, organizationId, { publishedAt: new Date() });
  const assign = (owner: string) =>
    saveJobPeople(t.db, viewer, {
      jobId,
      actorPersonId: member.id,
      people: { owners: [owner], interviewers: [] },
    });
  await assign(member.id);
  await setJobAssigneeOnly(t.db, viewer, { jobId, actorPersonId: member.id, assigneeOnly: true });
  await t.db
    .insert(matchCards)
    .values({ organizationId, jobId, personId: matched.id, round: 1, position: 0 });
  await recordInterest(t.db, viewer, {
    actorToken: applicant.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: applicant.subjectToken,
    jobId,
  });
  const { call, close } = await connectTools(
    [...POOL_TOOLS, listMatchedCandidatesTool, listJobInterestsTool],
    context({ credential: { realm: "employer", personId: member.id, scopes: ["*"] } }),
  );
  try {
    const matches = z
      .object(listMatchedCandidatesTool.outputSchema)
      .parse((await call("list_matched_candidates", { jobId })).structuredContent);
    const panel = z
      .object(listJobInterestsTool.outputSchema)
      .parse((await call("list_job_interests", { jobId })).structuredContent);
    const rows = [first(matches.candidates), first(panel.interests)];
    expect(rows.map((row) => row.personToken)).toEqual([
      matched.subjectToken,
      applicant.subjectToken,
    ]);
    const before = await sideSignals();
    const shown = await t.db.select().from(impressions);
    for (const [i, row] of rows.entries()) {
      expect(row.person).toMatchObject({ kind: "anonymous" });
      expect(row.person).not.toHaveProperty("personId");
      expect(row).not.toHaveProperty("personId");
      const target = { personToken: row.personToken };
      const read = () => call("get_candidate_evaluation", target);
      const initial = await read();
      expect(initial.isError, initial.content[0]?.text).toBeFalsy();
      expect(initial.structuredContent).toEqual({
        evaluated: false,
        evaluation: null,
        requestEvaluations: [],
      });
      await call("save_candidate_evaluation", { ...target, grade: "A" });
      const saved = await call("save_candidate_evaluation", { ...target, note: "Interview" });
      expect(saved.structuredContent).toMatchObject({ grade: "A", note: "Interview" });
      const byToken = (await read()).structuredContent;
      expect(byToken).toMatchObject({ evaluated: true, evaluation: saved.structuredContent });
      expect(
        (await call("get_candidate_evaluation", { personId: i === 0 ? matched.id : applicant.id }))
          .structuredContent,
      ).toEqual(byToken);
    }
    expect(poolsOf(await call("list_talent_pools", {}))).toEqual([]);
    const add = (args: Record<string, unknown>) => call("add_talent_pool_member", args);
    const watch = { personToken: first(rows).personToken, watchlist: true };
    const memberRow = (await add(watch)).structuredContent;
    expect(memberRow).toMatchObject({ personId: matched.id, source: "manual" });
    expect((await add(watch)).structuredContent).toEqual(memberRow);
    expect((await add({ watchlist: true, personId: matched.id })).structuredContent).toEqual(
      memberRow,
    );
    expect(poolsOf(await call("list_talent_pools", {}))).toMatchObject([
      { kind: "watchlist", aggregates: { members: 1 } },
    ]);
    const pool = await saveTalentPool(t.db, viewer, { personId: member.id }, { name: "Team" });
    expect(
      (await add({ poolId: pool.id, personToken: applicant.subjectToken })).structuredContent,
    ).toMatchObject({ poolId: pool.id, personId: applicant.id });
    expect(await sideSignals()).toEqual(before);
    expect(await t.db.select().from(impressions)).toEqual(shown);
    await assign(other.id);
    for (const name of candidateOperations) {
      const denied = await call(
        name,
        name === "add_talent_pool_member" ? watch : { personToken: watch.personToken },
      );
      expect(toolErrorEnvelopeOf(denied)?.error.reason).toBe("person_not_found");
    }
  } finally {
    await close();
  }
});

it("rejects ambiguous targets, invalid destinations and writes through a read-only key", async () => {
  const { id: personId, subjectToken: personToken } = await seedPerson("Candidate");
  const { call, close } = await connectedClient();
  try {
    for (const name of candidateOperations) {
      for (const invalid of [{}, { personToken: "bad" }, { personId, personToken }]) {
        const result = await call(
          name,
          name === "add_talent_pool_member" ? { ...invalid, watchlist: true } : invalid,
        );
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toBeUndefined();
      }
    }
    for (const destination of [
      {},
      { watchlist: false },
      { watchlist: true, poolId: randomUUID() },
    ]) {
      const result = await call("add_talent_pool_member", { personToken, ...destination });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toBeUndefined();
    }
  } finally {
    await close();
  }
  const reader = await connectedClient(
    context({
      credential: { realm: "employer", personId: null, scopes: ["evaluation:read", "pool:read"] },
    }),
  );
  try {
    for (const name of ["save_candidate_evaluation", "add_talent_pool_member"]) {
      const denied = await reader.call(
        name,
        name === "add_talent_pool_member" ? { personToken, watchlist: true } : { personToken },
      );
      expect(toolErrorEnvelopeOf(denied)?.error.reason).toBe("insufficient_scope");
    }
  } finally {
    await reader.close();
  }
  expect(await t.db.select().from(talentPools)).toHaveLength(0);
  expect(await t.db.select().from(candidateEvaluations)).toHaveLength(0);
});
describe("list_talent_pools", () => {
  it("returns the organization's pools with aggregates; watchlist included; empty organization → []; no impressions", async () => {
    const { client, close } = await connectedClient();
    try {
      expect(poolsOf(await call(client, "list_talent_pools"))).toEqual([]);

      const person = await seedPerson("Candidate");
      await surfaceForTest(t.db, { organizationId, personId: person.id });
      const pool = await saveTalentPool(
        t.db,
        viewer,
        { personId: null },
        { name: "ML infrastructure" },
      );
      await t.db.insert(talentPoolMembers).values({
        organizationId: organizationId,
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      });
      await addToWatchlist(t.db, viewer, person.id);
      // The other organization's pool must be invisible.
      await saveTalentPool(
        t.db,
        { organizationId: otherOrganizationId },
        { personId: null },
        { name: "External pool" },
      );

      const pools = poolsOf(await call(client, "list_talent_pools"));
      expect(pools.map((entry) => entry.name)).toEqual(["ML infrastructure", WATCHLIST_POOL_NAME]);
      const ml = pools[0];
      expect(ml?.jobId).toBeNull();
      expect(ml?.aggregates).toEqual({
        members: 1,
        uncontacted: 1,
        evaluated: 0,
        unevaluated: 1,
      });
      expect(pools[1]?.kind).toBe("watchlist");

      // Aggregate numbers only — no person-level exposure was logged.
      expect(await t.db.select().from(impressions)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("walks pool pages by keyset cursor and refuses a bad cursor", async () => {
    await saveTalentPool(t.db, viewer, { personId: null }, { name: "a-pool" });
    await saveTalentPool(t.db, viewer, { personId: null }, { name: "b-pool" });
    await saveTalentPool(t.db, viewer, { personId: null }, { name: "c-pool" });
    const { client, close } = await connectedClient();
    try {
      const callList = (args: Record<string, unknown>) => call(client, "list_talent_pools", args);
      await expectPagedWalk({
        call: callList,
        itemsField: "pools",
        keyOf: (pool) => (pool as { id: string }).id,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callList, "list_talent_pools");
    } finally {
      await close();
    }
  });
});

describe("list_talent_pool_members composition and exposure-or-fail", () => {
  it("walks member pages by keyset cursor and refuses a bad cursor", async () => {
    const pool = await saveTalentPool(t.db, viewer, { personId: null }, { name: "walk-pool" });
    for (const name of ["Walker One", "Walker Two", "Walker Three"]) {
      const person = await seedPerson(name);
      await t.db.insert(talentPoolMembers).values({
        organizationId: organizationId,
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      });
    }
    const { client, close } = await connectedClient();
    try {
      const callList = (args: Record<string, unknown>) =>
        call(client, "list_talent_pool_members", { poolId: pool.id, ...args });
      await expectPagedWalk({
        call: callList,
        itemsField: "members",
        keyOf: (member) => (member as { personId: string }).personId,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callList, "list_talent_pool_members");
    } finally {
      await close();
    }
  });

  it("entries carry card + contacted + evaluation; one impression per entry with the pool surface/ranker", async () => {
    const rustacean = await seedPerson("Taro Rust", {
      skills: [{ name: "Rust", provenance: "provided" }],
      openToWork: true,
      mobility: "actively_looking",
      desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
    });
    const plain = await seedPerson("Hana Regular");
    const pool = await saveTalentPool(
      t.db,
      viewer,
      { personId: null },
      { name: "ML infrastructure" },
    );
    for (const person of [rustacean, plain]) {
      await t.db.insert(talentPoolMembers).values({
        organizationId: organizationId,
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      });
    }
    const { client, close } = await connectedClient();
    try {
      await call(client, "save_candidate_evaluation", {
        personId: rustacean.id,
        grade: "S",
        note: "Meet urgently",
      });
      const members = membersOf(
        await call(client, "list_talent_pool_members", { poolId: pool.id }),
      );
      expect(members).toHaveLength(2);
      const evaluated = members.find((member) => member.personId === rustacean.id);
      expect(evaluated?.personToken).toBe(rustacean.subjectToken);
      expect(evaluated?.source).toBe("manual");
      expect(evaluated?.contacted).toBe(false);
      // A manually-added member holds no grant → the handle (ADR-0200).
      expect(evaluated?.card.name).toBe(anonymousHandleOf(rustacean.id));
      expect(evaluated?.card.skills).toEqual(["Rust"]);
      // The card carries the per-currency rows, never the retired single range.
      expect(evaluated?.card.desiredSalaries).toEqual([
        { currency: "JPY", min: 8_000_000, unit: "YEAR" },
      ]);
      expect("desiredSalary" in (evaluated?.card ?? {})).toBe(false);
      expect(evaluated?.card.intent?.mobility).toBe("actively_looking");
      expect(evaluated?.evaluation?.grade).toBe("S");
      expect(evaluated?.evaluation?.note).toBe("Meet urgently");
      const never = members.find((member) => member.personId === plain.id);
      expect(never?.evaluation).toBeNull();
      // No intent disclosure while openToWork is off (ADR-0084).
      expect(never?.card.intent).toBeUndefined();

      // Exactly one impression per returned entry, list order = rank.
      const rows = await t.db.select().from(impressions);
      expect(rows).toHaveLength(2);
      const byRank = [...rows].sort((a, b) => a.rank - b.rank);
      byRank.forEach((row, rank) => {
        expect(row.surface).toBe("mcp:talent-pool");
        expect(row.rankerVersion).toBe("pool:member-recency:1");
        expect(row.rank).toBe(rank);
        expect(row.itemKind).toBe("person");
        expect(row.itemRef).toBe(members[rank]?.personToken);
        expect(row.viewerToken).toBe(viewer.viewerToken);
      });
      expect(new Set(rows.map((row) => row.setHash)).size).toBe(1);
    } finally {
      await close();
    }
  });

  it("pool_not_found is verbatim and logs zero impressions", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_talent_pool_members", { poolId: randomUUID() });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe("no such talent pool in this organization");
      expect(await t.db.select().from(impressions)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("membership writes are idempotent", () => {
  it("add is idempotent (first source preserved), watchlist add works (★ parity); remove is idempotent", async () => {
    const person = await seedPerson("Candidate");
    await surfaceForTest(t.db, { organizationId, personId: person.id });
    const pool = await saveTalentPool(
      t.db,
      viewer,
      { personId: null },
      { name: "ML infrastructure" },
    );
    // A membership already exists — the re-add must return it UNCHANGED
    // (the first add's row preserved).
    await t.db.insert(talentPoolMembers).values({
      organizationId: organizationId,
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });
    const watchlist = first(
      await t.db
        .insert(persons)
        .values({ name: "★Target", resume: resume("★Target") })
        .returning(),
    );
    await surfaceForTest(t.db, { organizationId, personId: watchlist.id });
    const { client, close } = await connectedClient();
    try {
      const readd = await call(client, "add_talent_pool_member", {
        poolId: pool.id,
        personId: person.id,
      });
      expect(readd.isError).toBeFalsy();
      expect(readd.structuredContent).toMatchObject({ source: "manual" });
      expect(await t.db.select().from(talentPoolMembers)).toHaveLength(1);

      // ★ parity: adding to the watchlist through the same tool.
      await addToWatchlist(t.db, viewer, person.id);
      const pools = poolsOf(await call(client, "list_talent_pools"));
      const watchlistPool = pools.find((entry) => entry.kind === "watchlist");
      expect(watchlistPool).toBeDefined();
      const starAdd = await call(client, "add_talent_pool_member", {
        poolId: watchlistPool?.id ?? "",
        personId: watchlist.id,
      });
      expect(starAdd.isError).toBeFalsy();
      expect(starAdd.structuredContent).toMatchObject({ source: "manual" });

      // Refusals verbatim (garbage ≡ cross-organization, zero writes).
      const noPool = await call(client, "add_talent_pool_member", {
        poolId: randomUUID(),
        personId: person.id,
      });
      expect(noPool.content[0]?.text).toBe("no such talent pool in this organization");
      const noPerson = await call(client, "add_talent_pool_member", {
        poolId: pool.id,
        personId: randomUUID(),
      });
      expect(noPerson.content[0]?.text).toBe("no such person in this organization");

      // remove: removes, and an absent membership is the same success.
      const removed = await call(client, "remove_talent_pool_member", {
        poolId: pool.id,
        personId: person.id,
      });
      expect(removed.isError).toBeFalsy();
      const again = await call(client, "remove_talent_pool_member", {
        poolId: pool.id,
        personId: person.id,
      });
      expect(again.isError).toBeFalsy();
      expect(
        (await t.db.select().from(talentPoolMembers)).filter((row) => row.poolId === pool.id),
      ).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("only a candidate who surfaced to the organization can be added", () => {
  it("a candidate the organization never met answers the same person_not_found envelope as an id that names no one, to a bound member and an unbound key alike, with zero writes", async () => {
    const member = await seedPerson("Hiring Staff");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: member.id, role: "member" });
    const unmet = await seedStranger("Uncontacted Candidate");
    // Met only by the other organization: its match card does not surface them here.
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId: unmet.id });
    const pool = await saveTalentPool(
      t.db,
      viewer,
      { personId: null },
      { name: "ML infrastructure" },
    );
    for (const personId of [member.id, null]) {
      const { client, close } = await connectedClient(
        context({ credential: { scopes: ["*"], personId, realm: "employer" } }),
      );
      try {
        const missing = await call(client, "add_talent_pool_member", {
          poolId: pool.id,
          personId: randomUUID(),
        });
        expect(missing.isError).toBe(true);
        expect(toolErrorEnvelopeOf(missing)?.error).toMatchObject({
          code: "refused",
          reason: "person_not_found",
        });
        const refused = await call(client, "add_talent_pool_member", {
          poolId: pool.id,
          personId: unmet.id,
        });
        expect(refused.isError).toBe(true);
        expect(toolErrorEnvelopeOf(refused)).toEqual(toolErrorEnvelopeOf(missing));
        expect(refused.content).toEqual(missing.content);
      } finally {
        await close();
      }
    }
    expect(await t.db.select().from(talentPoolMembers)).toHaveLength(0);
  });
});

describe("only a candidate who surfaced to the caller through a job it can see is evaluated or read", () => {
  it("a candidate met by another organization only, or only on an assignee-only job the caller cannot see, answers the same person_not_found envelope as an id that names no one, to a bound member and an unbound key alike, with zero writes; the job's assignee is served", async () => {
    const member = await seedPerson("Hiring Staff");
    const assignee = await seedPerson("Hidden Staff");
    for (const staff of [member, assignee]) {
      await t.db
        .insert(orgMemberships)
        .values({ organizationId, personId: staff.id, role: "member" });
    }
    const hiddenJob = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Private posting",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Private posting",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
        })
        .returning(),
    );
    await saveJobPeople(t.db, viewer, {
      jobId: hiddenJob.id,
      actorPersonId: assignee.id,
      people: { owners: [assignee.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId: hiddenJob.id,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    const metElsewhere = await seedStranger("Outside Candidate");
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId: metElsewhere.id });
    const metOnHiddenJob = await seedStranger("Hidden Candidate");
    await surfaceForTest(t.db, {
      organizationId,
      personId: metOnHiddenJob.id,
      jobId: hiddenJob.id,
    });
    // A row written straight into the table is not read for them either.
    await t.db.insert(candidateEvaluations).values({
      organizationId,
      personId: metElsewhere.id,
      grade: "A",
      note: "Directly inserted row",
    });
    const deleted = await seedStranger("Deleted");
    await t.db.delete(persons).where(eq(persons.id, deleted.id));
    const stranger = await seedStranger("Not met");
    const rowsBefore = await t.db.select().from(candidateEvaluations);
    for (const personId of [member.id, null]) {
      const { client, close } = await connectedClient(
        context({ credential: { scopes: ["*"], personId, realm: "employer" } }),
      );
      try {
        const absent = randomUUID();
        const missingSave = await call(client, "save_candidate_evaluation", {
          personId: absent,
          grade: "S",
        });
        const missingGet = await call(client, "get_candidate_evaluation", { personId: absent });
        for (const missing of [missingSave, missingGet]) {
          expect(missing.isError).toBe(true);
          expect(toolErrorEnvelopeOf(missing)?.error).toMatchObject({
            code: "refused",
            reason: "person_not_found",
          });
        }
        for (const unsurfaced of [metElsewhere.id, metOnHiddenJob.id]) {
          const saved = await call(client, "save_candidate_evaluation", {
            personId: unsurfaced,
            grade: "S",
          });
          expect(toolErrorEnvelopeOf(saved)).toEqual(toolErrorEnvelopeOf(missingSave));
          expect(saved.content).toEqual(missingSave.content);
          const got = await call(client, "get_candidate_evaluation", { personId: unsurfaced });
          expect(toolErrorEnvelopeOf(got)).toEqual(toolErrorEnvelopeOf(missingGet));
          expect(got.content).toEqual(missingGet.content);
        }

        const watch = { watchlist: true };
        const missingAdd = await call(client, "add_talent_pool_member", {
          ...watch,
          personToken: absent,
        });
        expect(toolErrorEnvelopeOf(missingAdd)?.error).toMatchObject({
          reason: "person_not_found",
        });
        for (const [name, args, missing] of [
          ["get_candidate_evaluation", {}, missingGet],
          ["save_candidate_evaluation", { grade: "S" }, missingSave],
          ["add_talent_pool_member", watch, missingAdd],
        ] as const) {
          for (const personToken of [
            absent,
            deleted.subjectToken,
            stranger.subjectToken,
            metElsewhere.subjectToken,
            metOnHiddenJob.subjectToken,
            member.id,
          ]) {
            const denied = await call(client, name, { ...args, personToken });
            expect(denied.structuredContent).toEqual(missing.structuredContent);
            expect(denied.content).toEqual(missing.content);
          }
        }
        const noPool = await call(client, "add_talent_pool_member", {
          poolId: randomUUID(),
          personToken: absent,
        });
        expect(toolErrorEnvelopeOf(noPool)?.error.reason).toBe("pool_not_found");
        expect(await t.db.select().from(talentPools)).toHaveLength(0);
        if (personId === null) {
          // Naming the job's assignee as the viewer does not lend the key their sight.
          const named = await call(client, "get_candidate_evaluation", {
            personId: metOnHiddenJob.id,
            viewerPersonId: assignee.id,
          });
          expect(toolErrorEnvelopeOf(named)).toEqual(toolErrorEnvelopeOf(missingGet));
          expect(named.content).toEqual(missingGet.content);
        }
      } finally {
        await close();
      }
    }
    expect(await t.db.select().from(candidateEvaluations)).toEqual(rowsBefore);
    const { client, close } = await connectedClient(
      context({ credential: { scopes: ["*"], personId: assignee.id, realm: "employer" } }),
    );
    try {
      const saved = await call(client, "save_candidate_evaluation", {
        personId: metOnHiddenJob.id,
        grade: "S",
      });
      expect(saved.isError).toBeFalsy();
      const got = await call(client, "get_candidate_evaluation", { personId: metOnHiddenJob.id });
      expect(got.isError).toBeFalsy();
      expect(got.structuredContent).toMatchObject({ evaluated: true });
    } finally {
      await close();
    }
  });
});

function expectEvaluatedState(got: ToolCallResult) {
  const parsed = z
    .object({ evaluated: z.boolean(), evaluation: candidateEvaluationSchema.nullable() })
    .parse(got.structuredContent);
  expect(parsed.evaluated).toBe(true);
  expect(parsed.evaluation?.note).toBe("Schedule the first interview soon");
}

describe("evaluation read/write over MCP", () => {
  it("save creates/merges; a same-values call changes nothing", async () => {
    const person = await seedPerson("Candidate");
    const { client, close } = await connectedClient();
    try {
      const saved = await call(client, "save_candidate_evaluation", {
        personId: person.id,
        grade: "S",
        note: "Schedule the first interview soon",
      });
      expect(saved.isError).toBeFalsy();
      const state = candidateEvaluationSchema.parse(saved.structuredContent);
      expect(state.grade).toBe("S");
      expect(state).not.toHaveProperty("shortlisted");
      expect(state).not.toHaveProperty("labels");

      // Same-values call is a no-op; merge keeps omitted fields.
      const again = await call(client, "save_candidate_evaluation", {
        personId: person.id,
        grade: "S",
      });
      expect(again.isError).toBeFalsy();
      expect(candidateEvaluationSchema.parse(again.structuredContent).note).toBe(
        "Schedule the first interview soon",
      );
      // Nothing is rewritten: the answer is the first one, `updatedAt` included.
      expect(candidateEvaluationSchema.parse(again.structuredContent)).toEqual(state);

      // get: evaluated true + the state; never-evaluated → evaluated false, no refusal.
      const got = await call(client, "get_candidate_evaluation", { personId: person.id });
      expectEvaluatedState(got);
      const fresh = await seedPerson("Unevaluated");
      const none = await call(client, "get_candidate_evaluation", { personId: fresh.id });
      expect(none.isError).toBeFalsy();
      expect(none.structuredContent).toEqual({
        evaluated: false,
        evaluation: null,
        requestEvaluations: [],
      });
    } finally {
      await close();
    }
  });

  it("person_not_found verbatim; retired params never reach storage; malformed grade refuses at the SDK boundary", async () => {
    const person = await seedPerson("Candidate");
    const { client, close } = await connectedClient();
    try {
      const notFound = await call(client, "save_candidate_evaluation", {
        personId: randomUUID(),
        grade: "A",
      });
      expect(notFound.isError).toBe(true);
      expect(notFound.content[0]?.text).toBe("no such person in this organization");

      const badGrade = await call(client, "save_candidate_evaluation", {
        personId: person.id,
        grade: "C",
      });
      expect(badGrade.isError).toBe(true);
      expect(await t.db.select().from(candidateEvaluations)).toHaveLength(0);

      // Retired shortlist and label parameters are structurally absent: the SDK boundary strips them and the
      // seam input cannot carry them. A caller still sending them changes NOTHING in storage.
      const retired = await call(client, "save_candidate_evaluation", {
        personId: person.id,
        grade: "A",
        shortlisted: true,
        labels: ["Urgent"],
      });
      expect(retired.isError).toBeFalsy();
      expect(retired.structuredContent).not.toHaveProperty("shortlisted");
      expect(retired.structuredContent).not.toHaveProperty("labels");
      const [row] = await t.db.select().from(candidateEvaluations);
      expect(row?.grade).toBe("A");
    } finally {
      await close();
    }
  });

  it("a CHANGED note over 300 chars refuses with note_too_long; resending a stored long note passes", async () => {
    const person = await seedPerson("Candidate");
    const legacyNote = "Urgent referral\n".concat("€".repeat(600));
    // Simulate a migration-folded legacy row (past 300, inside 2000).
    await t.db.insert(candidateEvaluations).values({
      organizationId: organizationId,
      personId: person.id,
      grade: "A",
      note: legacyNote,
    });
    const { client, close } = await connectedClient();
    try {
      const tooLong = await call(client, "save_candidate_evaluation", {
        personId: person.id,
        note: "a".repeat(301),
      });
      expect(tooLong.isError).toBe(true);
      expect(tooLong.content[0]?.text).toBe("a changed note must be at most 300 characters");
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(tooLong)).error).toEqual({
        code: "refused",
        reason: "note_too_long",
      });

      // The verbatim stored note rides along with a grade edit untouched.
      const graded = await call(client, "save_candidate_evaluation", {
        personId: person.id,
        grade: "S",
        note: legacyNote,
      });
      expect(graded.isError).toBeFalsy();
      const state = candidateEvaluationSchema.parse(graded.structuredContent);
      expect(state.grade).toBe("S");
      expect(state.note).toBe(legacyNote);
    } finally {
      await close();
    }
  });
});

describe("zero side-signals and org scoping", () => {
  it("all three writes produce 0 notification_deliveries and 0 interests", async () => {
    const person = await seedPerson("Candidate", {
      skills: [{ name: "Rust", provenance: "provided" }],
    });
    await surfaceForTest(t.db, { organizationId, personId: person.id });
    const pool = await saveTalentPool(
      t.db,
      viewer,
      { personId: null },
      { name: "ML infrastructure" },
    );
    const { client, close } = await connectedClient();
    try {
      const added = await call(client, "add_talent_pool_member", {
        poolId: pool.id,
        personId: person.id,
      });
      expect(added.isError).toBeFalsy();
      await call(client, "save_candidate_evaluation", { personId: person.id, grade: "B" });
      await call(client, "remove_talent_pool_member", { poolId: pool.id, personId: person.id });
      expect(await sideSignals()).toEqual({ deliveries: 0, interests: 0 });
      // Only the member LISTING logs impressions; the writes logged none.
      expect(await t.db.select().from(impressions)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("the other org's viewer sees no pools; its evaluation of the service-global person lands in its OWN org", async () => {
    const person = await seedPerson("Candidate");
    // The other organization met the person too, so it may evaluate them.
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId: person.id });
    const pool = await saveTalentPool(
      t.db,
      viewer,
      { personId: null },
      { name: "ML infrastructure" },
    );
    await t.db.insert(talentPoolMembers).values({
      organizationId: organizationId,
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });
    const otherViewer: ViewerContext = {
      organizationId: otherOrganizationId,
      viewerToken: randomUUID(),
    };
    const { client, close } = await connectedClient(context({ viewer: otherViewer }));
    try {
      // Pools stay org-owned: nothing lists, and this org's pool refuses.
      expect(poolsOf(await call(client, "list_talent_pools"))).toEqual([]);
      const list = await call(client, "list_talent_pool_members", { poolId: pool.id });
      expect(list.content[0]?.text).toBe("no such talent pool in this organization");
      // Evaluations are org-scoped rows over the service-global person: the
      // other org starts unevaluated, and its write lands in its own org.
      const before = await call(client, "get_candidate_evaluation", { personId: person.id });
      expect(before.isError).toBeFalsy();
      expect(before.structuredContent).toEqual({
        evaluated: false,
        evaluation: null,
        requestEvaluations: [],
      });
      const save = await call(client, "save_candidate_evaluation", {
        personId: person.id,
        grade: "A",
      });
      expect(save.isError).toBeFalsy();
      expect(candidateEvaluationSchema.parse(save.structuredContent).grade).toBe("A");
      const rows = await t.db.select().from(candidateEvaluations);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.organizationId).toBe(otherOrganizationId);
    } finally {
      await close();
    }
  });
});

describe("the assignee-only viewer axis rides the credential's bound person (ADR-0149)", () => {
  it("aggregates.uncontacted and each row's contacted answer per credential: assignee sees the confidential contact, a bound non-assignee and an unbound key do not (AC6)", async () => {
    const assignee = await seedPerson("Assigned Employee");
    const stranger = await seedPerson("External Staff");
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: assignee.id, role: "member" },
      { organizationId, personId: stranger.id, role: "member" },
    ]);
    const pool = await saveTalentPool(
      t.db,
      viewer,
      { personId: null },
      { name: "Confidential project" },
    );
    const candidate = await seedPerson("Contacted Candidate");
    await t.db.insert(talentPoolMembers).values({
      organizationId,
      poolId: pool.id,
      personId: candidate.id,
      source: "manual",
    });
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Confidential Role",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Confidential Role",
            description: "Quiet search.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await saveJobPeople(t.db, viewer, {
      jobId,
      actorPersonId: null,
      people: { owners: [assignee.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    // The candidate's ONLY contact basis: the confidential job's thread.
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: assignee.id, role: "employer" },
      ],
    });

    for (const [personId, sees] of [
      [assignee.id, true],
      [stranger.id, false],
      [null, false],
    ] as const) {
      const ctx = context({
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
      const { client, close } = await connectedClient(ctx);
      try {
        const [poolsResult, membersResult] = [
          await call(client, "list_talent_pools"),
          await call(client, "list_talent_pool_members", { poolId: pool.id }),
        ];
        // One viewer determines both aggregate and row flags (ruling 2).
        const listed = poolsOf(poolsResult).find((entry) => entry.id === pool.id);
        expect(listed?.aggregates.uncontacted).toBe(sees ? 0 : 1);
        const member = membersOf(membersResult).find((m) => m.personId === candidate.id);
        expect(member?.contacted).toBe(sees);
      } finally {
        await close();
      }
    }
  });
});

describe("get_candidate_evaluation's requestEvaluations rollup reads with the viewer's visibility", () => {
  const rollupSchema = z.object({
    evaluated: z.boolean(),
    evaluation: candidateEvaluationSchema.nullable(),
    requestEvaluations: z.array(personItemEvaluationSchema),
  });
  const rollupOf = (result: ToolCallResult) => rollupSchema.parse(result.structuredContent);

  async function seedMember(role: "admin" | "member" | "evaluator", name: string) {
    const person = await seedPerson(name);
    await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
    return person;
  }

  async function seedJob(title: string) {
    return first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title,
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title,
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
        })
        .returning(),
    );
  }

  /** File one manual request for `candidate` through the seams and save the evaluator's answer; returns the request id. */
  async function seedEvaluated(input: {
    requester: { id: string };
    evaluator: { id: string };
    candidate: { id: string };
    job: { id: string };
    grade: "S" | "A" | "B" | null;
    note: string;
    aspectAnswers: Array<{ aspect: string; type: "text"; answer: string }>;
    evaluatedAt: Date;
  }): Promise<string> {
    const { request } = await requestEvaluation(
      t.db,
      viewer,
      { personId: input.requester.id },
      {
        jobId: input.job.id,
        requesterPersonId: input.requester.id,
        evaluatorPersonId: input.evaluator.id,
        personIds: [input.candidate.id],
      },
    );
    await saveEvaluationRequestItem(t.db, viewer, {
      requestId: request.id,
      personId: input.candidate.id,
      actorPersonId: input.evaluator.id,
      grade: input.grade,
      aspectAnswers: input.aspectAnswers,
      note: input.note,
    });
    await t.db
      .update(evaluationRequestItems)
      .set({ evaluatedAt: input.evaluatedAt })
      .where(eq(evaluationRequestItems.requestId, request.id));
    return request.id;
  }

  /** A workflow-filed (`interview`) request with its saved answer, written as rows — the post-interview scan is not under test here. */
  async function seedInterviewEvaluated(input: {
    evaluator: { id: string };
    candidate: { id: string };
    job: { id: string };
    evaluatedAt: Date;
  }): Promise<string> {
    const request = first(
      await t.db
        .insert(evaluationRequests)
        .values({
          organizationId,
          jobId: input.job.id,
          requesterPersonId: null,
          evaluatorPersonId: input.evaluator.id,
          origin: "interview",
          interviewSlotId: null,
        })
        .returning(),
    );
    await t.db.insert(evaluationRequestItems).values({
      organizationId,
      requestId: request.id,
      personId: input.candidate.id,
      grade: "S",
      aspectAnswers: [{ aspect: "Interview discussion", type: "text", answer: "Precise answers" }],
      note: "Post-interview feedback.",
      evaluatedAt: input.evaluatedAt,
    });
    return request.id;
  }

  /** Two evaluated items (manual, then a newer interview one by another evaluator) for one candidate. */
  async function seedRollupFixture() {
    const requester = await seedMember("member", "Requester");
    const evaluatorA = await seedMember("member", "Reviewer A");
    const evaluatorB = await seedMember("member", "Reviewer B");
    const reader = await seedMember("member", "Viewer");
    const candidate = await seedPerson("Candidate");
    const job = await seedJob("Founding Engineer");
    const manual = await seedEvaluated({
      requester,
      evaluator: evaluatorA,
      candidate,
      job,
      grade: "A",
      note: "Clear explanation of design.",
      aspectAnswers: [{ aspect: "Design skills", type: "text", answer: "Appropriate abstraction" }],
      evaluatedAt: new Date("2026-01-10T09:00:00Z"),
    });
    const interview = await seedInterviewEvaluated({
      evaluator: evaluatorB,
      candidate,
      job,
      evaluatedAt: new Date("2026-01-12T09:00:00Z"),
    });
    return { requester, evaluatorA, evaluatorB, reader, candidate, job, manual, interview };
  }

  const bound = (personId: string | null, scopes: string[] = ["*"]) =>
    context({ credential: { scopes, personId, realm: "employer" } });

  it("AC1: a bound member reads both saved evaluations newest first with the seam's values; the organization row is a separate fact; no impression", async () => {
    const rollupFixture = await seedRollupFixture();
    const { client, close } = await connectedClient(bound(rollupFixture.reader.id));
    try {
      const got = await call(client, "get_candidate_evaluation", {
        personId: rollupFixture.candidate.id,
      });
      expect(got.isError).toBeFalsy();
      const rollup = rollupOf(got);
      expect(rollup.evaluated).toBe(false);
      expect(rollup.evaluation).toBeNull();
      expect(rollup.requestEvaluations.map((row) => row.requestId)).toEqual([
        rollupFixture.interview,
        rollupFixture.manual,
      ]);
      expect(rollup.requestEvaluations[0]).toEqual({
        requestId: rollupFixture.interview,
        jobId: rollupFixture.job.id,
        agreementId: null,
        evaluatorPersonId: rollupFixture.evaluatorB.id,
        origin: "interview",
        interviewSlotId: null,
        evaluatedAt: "2026-01-12T09:00:00.000Z",
        evaluation: {
          grade: "S",
          aspectAnswers: [
            { aspect: "Interview discussion", type: "text", answer: "Precise answers" },
          ],
          note: "Post-interview feedback.",
          evaluatedAt: "2026-01-12T09:00:00.000Z",
        },
      });
      expect(rollup.requestEvaluations[1]).toEqual({
        requestId: rollupFixture.manual,
        jobId: rollupFixture.job.id,
        agreementId: null,
        evaluatorPersonId: rollupFixture.evaluatorA.id,
        origin: "manual",
        interviewSlotId: null,
        evaluatedAt: "2026-01-10T09:00:00.000Z",
        evaluation: {
          grade: "A",
          aspectAnswers: [
            { aspect: "Design skills", type: "text", answer: "Appropriate abstraction" },
          ],
          note: "Clear explanation of design.",
          evaluatedAt: "2026-01-10T09:00:00.000Z",
        },
      });
      // The organization-level quick grade arrives beside the rows, never merged into them.
      const saved = await call(client, "save_candidate_evaluation", {
        personId: rollupFixture.candidate.id,
        grade: "B",
        note: "Quick evaluation",
      });
      expect(saved.isError).toBeFalsy();
      const again = rollupOf(
        await call(client, "get_candidate_evaluation", { personId: rollupFixture.candidate.id }),
      );
      expect(again.evaluated).toBe(true);
      expect(again.evaluation?.grade).toBe("B");
      expect(again.requestEvaluations).toEqual(rollup.requestEvaluations);
      expect(await t.db.select().from(impressions)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("AC2: a key naming an evaluator-seat viewer and another organization's credentials (unbound, and its own bound member) read [] while the organization row still answers; a credential BOUND to the evaluator seat is refused the tool", async () => {
    const rollupFixture = await seedRollupFixture();
    const seat = await seedMember("evaluator", "Reviewer seat");
    const foreignMember = await seedPerson("External organization member");
    await t.db.insert(orgMemberships).values({
      organizationId: otherOrganizationId,
      personId: foreignMember.id,
      role: "member",
    });
    // The candidate surfaced to the other organization too, so its callers
    // reach the read and find no rows of this organization's.
    await surfaceForTest(t.db, {
      organizationId: otherOrganizationId,
      personId: rollupFixture.candidate.id,
    });
    const otherViewer: ViewerContext = {
      organizationId: otherOrganizationId,
      viewerToken: randomUUID(),
    };
    const seated = await connectedClient(bound(seat.id));
    const naming = await connectedClient(context());
    const foreign = await connectedClient(context({ viewer: otherViewer }));
    const foreignBound = await connectedClient(
      context({
        viewer: otherViewer,
        credential: { scopes: ["*"], personId: foreignMember.id, realm: "employer" },
      }),
    );
    try {
      // The evaluator's own AI does not reach the hiring team's read (ADR-0105).
      const asSeat = await call(seated.client, "get_candidate_evaluation", {
        personId: rollupFixture.candidate.id,
      });
      expect(toolErrorEnvelopeOf(asSeat)).toEqual({
        error: {
          code: "forbidden",
          reason: "seat_restricted",
          details: { requiredScope: "evaluation:read" },
        },
      });
      // The organization's own key, naming that seat as the viewer, is answered
      // with the audience the seam admits for it: nobody's request rows.
      const viaSeat = await call(naming.client, "get_candidate_evaluation", {
        personId: rollupFixture.candidate.id,
        viewerPersonId: seat.id,
      });
      expect(viaSeat.isError).toBeFalsy();
      expect(viaSeat.structuredContent).toEqual({
        evaluated: false,
        evaluation: null,
        requestEvaluations: [],
      });
      const crossOrg = await call(foreign.client, "get_candidate_evaluation", {
        personId: rollupFixture.candidate.id,
      });
      expect(crossOrg.isError).toBeFalsy();
      expect(crossOrg.structuredContent).toEqual({
        evaluated: false,
        evaluation: null,
        requestEvaluations: [],
      });
      // The other organization's own full member is a real viewer there, and
      // still reads nothing: the rows are this organization's.
      const crossOrgMember = await call(foreignBound.client, "get_candidate_evaluation", {
        personId: rollupFixture.candidate.id,
      });
      expect(crossOrgMember.isError).toBeFalsy();
      expect(crossOrgMember.structuredContent).toEqual({
        evaluated: false,
        evaluation: null,
        requestEvaluations: [],
      });
    } finally {
      await foreignBound.close();
      await foreign.close();
      await naming.close();
      await seated.close();
    }
  });

  it("AC3: an assignee_only job's saved evaluation is absent for a non-assignee member and present for the assignee; the normal job's row is in both", async () => {
    const rollupFixture = await seedRollupFixture();
    const confidential = await seedJob("Confidential Role");
    await saveJobPeople(t.db, viewer, {
      jobId: confidential.id,
      actorPersonId: rollupFixture.requester.id,
      people: { owners: [rollupFixture.requester.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId: confidential.id,
      assigneeOnly: true,
      actorPersonId: rollupFixture.requester.id,
    });
    const hidden = await seedEvaluated({
      requester: rollupFixture.requester,
      evaluator: rollupFixture.evaluatorA,
      candidate: rollupFixture.candidate,
      job: confidential,
      grade: "S",
      note: "",
      aspectAnswers: [],
      evaluatedAt: new Date("2026-02-01T09:00:00Z"),
    });
    for (const [personId, expected] of [
      [rollupFixture.reader.id, [rollupFixture.interview, rollupFixture.manual]],
      [rollupFixture.requester.id, [hidden, rollupFixture.interview, rollupFixture.manual]],
    ] as const) {
      const { client, close } = await connectedClient(bound(personId));
      try {
        const got = rollupOf(
          await call(client, "get_candidate_evaluation", { personId: rollupFixture.candidate.id }),
        );
        expect(got.requestEvaluations.map((row) => row.requestId)).toEqual(expected);
        expect(
          rollupOf(
            await call(client, "get_candidate_evaluation", {
              personToken: rollupFixture.candidate.subjectToken,
            }),
          ),
        ).toEqual(got);
      } finally {
        await close();
      }
    }
  });

  it("AC4: an unbound explicit-scope key reads [] with viewerPersonId omitted, the member's rows when it names a member, and ONE subject_not_member for a non-member, the candidate, or a garbage id", async () => {
    const rollupFixture = await seedRollupFixture();
    const outsider = await seedPerson("Outsider user");
    const { client, close } = await connectedClient(bound(null, ["evaluation:read"]));
    try {
      const omitted = await call(client, "get_candidate_evaluation", {
        personId: rollupFixture.candidate.id,
      });
      expect(omitted.isError).toBeFalsy();
      expect(omitted.structuredContent).toEqual({
        evaluated: false,
        evaluation: null,
        requestEvaluations: [],
      });
      const named = rollupOf(
        await call(client, "get_candidate_evaluation", {
          personId: rollupFixture.candidate.id,
          viewerPersonId: rollupFixture.reader.id,
        }),
      );
      expect(named.requestEvaluations.map((row) => row.requestId)).toEqual([
        rollupFixture.interview,
        rollupFixture.manual,
      ]);
      const refusals = [];
      for (const viewerPersonId of [outsider.id, rollupFixture.candidate.id, randomUUID()]) {
        const refused = await call(client, "get_candidate_evaluation", {
          personId: rollupFixture.candidate.id,
          viewerPersonId,
        });
        expect(refused.isError).toBe(true);
        refusals.push(refused);
      }
      expect(toolErrorEnvelopeOf(refusals[0])).toEqual({
        error: {
          code: "forbidden",
          reason: "subject_not_member",
          details: { requiredScope: "evaluation:read" },
        },
      });
      for (const refused of refusals) {
        expect(refused.content).toEqual(refusals[0]?.content);
      }
    } finally {
      await close();
    }
  });
});
