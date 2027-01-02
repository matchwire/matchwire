import { randomUUID } from "node:crypto";
import {
  anonymousHandleOf,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  WATCHLIST_POOL_NAME,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { ne } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  impressions,
  interests,
  jobs,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  talentPoolMembers,
  talentPools,
} from "./schema";
import { grantConsent, withdrawConsent } from "./consent";
import { saveCandidateEvaluation } from "./evaluations";
import { addCandidateRefusal, revokeCandidateRefusal } from "./candidate-refusals";
import { recordInterest } from "./interests";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { openThread, postMessage } from "./messaging";
import {
  addTalentPoolMember,
  addToWatchlist,
  deleteTalentPool,
  getTalentPool,
  listPoolMembersForViewer,
  listTalentPoolMembers,
  listTalentPools,
  listWatchlistPersonIds,
  POOL_MEMBER_RANKER_VERSION,
  removeFromWatchlist,
  removeTalentPoolMember,
  saveTalentPool,
  TalentPoolRefusedError,
  workStateCountsForPool,
} from "./talent-pools";
import {
  createTestDb,
  first,
  seedEngineExposure,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/** Real-database coverage of the talent-pool choke points per ADR-0056. */

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

/** A profile with skills and open-to-work intent, for tests that list the members of a pool. */
const matchingResume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "ML Match" },
  skills: [{ name: "Python" }, { name: "TensorFlow" }],
  // One work entry: the material gate is work-or-education only.
  work: [{ name: "Acme", position: "Engineer" }],
  openToWork: true,
  mobility: "actively_looking",
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 7_000_000, max: 9_000_000, unit: "YEAR" }],
};

/**
 * A person who surfaced to organization A (one released match card), so the
 * pool adds accept them; `surfaced: false` seeds one organization A never met.
 */
async function seedPerson(
  overrides: { email?: string | null; name?: string; resume?: object; surfaced?: boolean } = {},
) {
  const person = first(
    await t.db
      .insert(persons)
      .values({
        email: overrides.email,
        name: overrides.name ?? "Pool Person",
        resume: (overrides.resume ?? {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: overrides.name ?? "Pool Person" },
          // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        }) as any,
      })
      .returning(),
  );
  if (overrides.surfaced !== false) {
    await surfaceForTest(t.db, { organizationId, personId: person.id });
  }
  return person;
}

async function seedJob(overrides: { organizationId?: string; publishedAt?: Date | null } = {}) {
  const owner = overrides.organizationId ?? organizationId;
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: overrides.publishedAt === undefined ? new Date() : overrides.publishedAt,
      })
      .returning(),
  );
}

/** Counts across every table a pool write could (must not) touch. */
async function sideSignalCounts() {
  return {
    deliveries: (await t.db.select().from(notificationDeliveries)).length,
    interests: (await t.db.select().from(interests)).length,
    impressions: (await t.db.select().from(impressions)).length,
  };
}

async function poolRowCount(): Promise<number> {
  return (await t.db.select().from(talentPools)).length;
}

async function memberRowCount(): Promise<number> {
  return (await t.db.select().from(talentPoolMembers)).length;
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(TalentPoolRefusedError);
  expect((error as TalentPoolRefusedError).reason).toBe(reason);
}

describe("pool CRUD", () => {
  it("creates a plain pool, a target on an UNPUBLISHED job, renames, and re-anchors", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    expect(pool.kind).toBe("pool");
    expect(pool.jobId).toBeNull();

    const draftJob = await seedJob({ publishedAt: null });
    const target = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      {
        name: "Backend recruiting",
        jobId: draftJob.id,
      },
    );
    expect(target.kind).toBe("target");
    expect(target.jobId).toBe(draftJob.id);

    const renamed = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { id: pool.id, name: "ML infrastructure v2" },
    );
    expect(renamed.id).toBe(pool.id);
    expect(renamed.name).toBe("ML infrastructure v2");
    expect(renamed.kind).toBe("pool");

    // Declarative re-anchor: jobId present ⇒ target; absent ⇒ plain pool.
    const anchored = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      {
        id: pool.id,
        name: "ML infrastructure v2",
        jobId: draftJob.id,
      },
    );
    expect(anchored.kind).toBe("target");
    const detached = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      {
        id: target.id,
        name: "Backend recruiting",
      },
    );
    expect(detached.kind).toBe("pool");
    expect(detached.jobId).toBeNull();

    const listed = await listTalentPools(t.db, context(), { personId: null });
    expect(listed.map((entry) => entry.pool.id).sort()).toEqual([pool.id, target.id].sort());
  });

  it("duplicate_pool_name refuses create and rename alike, per organization only, zero writes", async () => {
    await saveTalentPool(t.db, context(), { personId: null }, { name: "ML infrastructure" });
    const other = await saveTalentPool(t.db, context(), { personId: null }, { name: "Other pool" });
    await expectRefusal(
      saveTalentPool(t.db, context(), { personId: null }, { name: "ML infrastructure" }),
      "duplicate_pool_name",
    );
    await expectRefusal(
      saveTalentPool(
        t.db,
        context(),
        { personId: null },
        { id: other.id, name: "ML infrastructure" },
      ),
      "duplicate_pool_name",
    );
    // The same name in ANOTHER organization is fine.
    await saveTalentPool(t.db, otherContext(), { personId: null }, { name: "ML infrastructure" });
    expect(await poolRowCount()).toBe(3);
  });

  it("pool_not_found: garbage / nonexistent / cross-organization ids are ONE refusal, zero writes", async () => {
    const mine = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const before = await poolRowCount();
    for (const id of ["not-a-uuid", randomUUID(), mine.id]) {
      await expectRefusal(
        saveTalentPool(t.db, otherContext(), { personId: null }, { id, name: "Takeover" }),
        "pool_not_found",
      );
      await expectRefusal(deleteTalentPool(t.db, otherContext(), id), "pool_not_found");
      await expectRefusal(
        getTalentPool(t.db, otherContext(), { personId: null }, id),
        "pool_not_found",
      );
      await expectRefusal(
        listTalentPoolMembers(t.db, otherContext(), { personId: null }, id),
        "pool_not_found",
      );
    }
    expect(await poolRowCount()).toBe(before);
    expect(first(await t.db.select().from(talentPools)).name).toBe("ML infrastructure");
  });

  it("job_not_found: garbage / nonexistent / cross-organization job anchors are ONE refusal, zero writes", async () => {
    const foreignJob = await seedJob({ organizationId: otherOrganizationId });
    for (const jobId of ["not-a-uuid", randomUUID(), foreignJob.id]) {
      await expectRefusal(
        saveTalentPool(t.db, context(), { personId: null }, { name: "Target", jobId }),
        "job_not_found",
      );
    }
    expect(await poolRowCount()).toBe(0);
  });

  it("empty name is a caller bug (RangeError), not a typed refusal", async () => {
    await expect(
      saveTalentPool(t.db, context(), { personId: null }, { name: "   " }),
    ).rejects.toThrow(RangeError);
  });

  it("deleting a pool cascades its members", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const person = await seedPerson();
    await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });
    expect(await memberRowCount()).toBe(1);
    await deleteTalentPool(t.db, context(), pool.id);
    expect(await poolRowCount()).toBe(0);
    expect(await memberRowCount()).toBe(0);
  });
});

describe("lazy, singular, immutable watchlist", () => {
  it("two concurrent adds create exactly ONE watchlist with the fixed name", async () => {
    const [p1, p2] = [
      await seedPerson({ name: "First person" }),
      await seedPerson({ name: "Second person" }),
    ];
    await Promise.all([
      addToWatchlist(t.db, context(), p1.id),
      addToWatchlist(t.db, context(), p2.id),
    ]);
    const pools = await t.db.select().from(talentPools);
    expect(pools).toHaveLength(1);
    expect(first(pools).kind).toBe("watchlist");
    expect(first(pools).name).toBe(WATCHLIST_POOL_NAME);
    expect(await listWatchlistPersonIds(t.db, context())).toEqual(new Set([p1.id, p2.id]));
  });

  it("watchlist_immutable: rename/re-anchor and delete refuse", async () => {
    const person = await seedPerson();
    await addToWatchlist(t.db, context(), person.id);
    const watchlist = first(await t.db.select().from(talentPools));
    await expectRefusal(
      saveTalentPool(t.db, context(), { personId: null }, { id: watchlist.id, name: "Rename" }),
      "watchlist_immutable",
    );
    await expectRefusal(deleteTalentPool(t.db, context(), watchlist.id), "watchlist_immutable");
  });

  it("rejects ordinary pools using the reserved watchlist name with duplicate_pool_name", async () => {
    await expectRefusal(
      saveTalentPool(t.db, context(), { personId: null }, { name: WATCHLIST_POOL_NAME }),
      "duplicate_pool_name",
    );
    expect(await poolRowCount()).toBe(0);
  });

  it("removeFromWatchlist is idempotent and NEVER creates the watchlist", async () => {
    const person = await seedPerson();
    await removeFromWatchlist(t.db, context(), person.id);
    expect(await poolRowCount()).toBe(0);
    expect(await listWatchlistPersonIds(t.db, context())).toEqual(new Set());

    await addToWatchlist(t.db, context(), person.id);
    await removeFromWatchlist(t.db, context(), person.id);
    await removeFromWatchlist(t.db, context(), person.id);
    expect(await listWatchlistPersonIds(t.db, context())).toEqual(new Set());
    // The (empty) watchlist itself survives — only membership toggles.
    expect(await poolRowCount()).toBe(1);
  });

  it("a refused watchlist add creates NO watchlist (zero-write refusal)", async () => {
    for (const personId of ["not-a-uuid", randomUUID()]) {
      await expectRefusal(addToWatchlist(t.db, context(), personId), "person_not_found");
    }
    expect(await poolRowCount()).toBe(0);
  });
});

describe("idempotent membership changes and typed refusals", () => {
  it("addTalentPoolMember is idempotent: the second call returns the SAME row, count stays 1", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const person = await seedPerson();
    const added = await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });
    const again = await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });
    expect(again).toEqual(added);
    expect(await memberRowCount()).toBe(1);
  });

  it("person_not_found: garbage / nonexistent persons are ONE refusal, zero writes", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    for (const personId of ["not-a-uuid", randomUUID()]) {
      await expectRefusal(
        addTalentPoolMember(t.db, context(), { poolId: pool.id, personId, source: "manual" }),
        "person_not_found",
      );
    }
    expect(await memberRowCount()).toBe(0);
  });

  it("a candidate who never surfaced to the organization is refused like a missing one, by the pool add and the watchlist add, with zero writes", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const unmet = await seedPerson({ surfaced: false });
    // Met only by organization B: B's match card does not surface them to A.
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId: unmet.id });
    await expectRefusal(
      addTalentPoolMember(t.db, context(), {
        poolId: pool.id,
        personId: unmet.id,
        source: "manual",
      }),
      "person_not_found",
    );
    await expectRefusal(addToWatchlist(t.db, context(), unmet.id), "person_not_found");
    expect(await memberRowCount()).toBe(0);
    expect(await poolRowCount()).toBe(1);
  });

  it("an existing membership does not make a candidate who never surfaced addable to another pool", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const other = await saveTalentPool(t.db, context(), { personId: null }, { name: "SRE" });
    const unmet = await seedPerson({ surfaced: false });
    await t.db
      .insert(talentPoolMembers)
      .values({ organizationId, poolId: pool.id, personId: unmet.id, source: "manual" });
    await expectRefusal(
      addTalentPoolMember(t.db, context(), {
        poolId: other.id,
        personId: unmet.id,
        source: "manual",
      }),
      "person_not_found",
    );
    await expectRefusal(addToWatchlist(t.db, context(), unmet.id), "person_not_found");
    expect(await memberRowCount()).toBe(1);
    expect(await poolRowCount()).toBe(2);
  });

  it("removeTalentPoolMember is idempotent (absent membership = no-op)", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const person = await seedPerson();
    await removeTalentPoolMember(t.db, context(), { poolId: pool.id, personId: person.id });
    // A garbage personId is the SAME no-op, never a raw PG cast error.
    await removeTalentPoolMember(t.db, context(), { poolId: pool.id, personId: "not-a-uuid" });
    await removeFromWatchlist(t.db, context(), "not-a-uuid");
    await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });
    await removeTalentPoolMember(t.db, context(), { poolId: pool.id, personId: person.id });
    await removeTalentPoolMember(t.db, context(), { poolId: pool.id, personId: person.id });
    expect(await memberRowCount()).toBe(0);
  });

  it("listTalentPoolMembers: added-desc order, card projection with NO contact fields, openToWork-gated intent", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const open = await seedPerson({ name: "Open candidate", resume: matchingResume });
    const closed = await seedPerson({
      email: "closed@example.com",
      name: "Closed candidate",
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Closed candidate" },
        openToWork: false,
        mobility: "actively_looking",
      },
    });
    await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: open.id,
      source: "manual",
    });
    // Force a strictly later addedAt for a deterministic added-desc order.
    const later = first(
      await t.db
        .insert(talentPoolMembers)
        .values({
          organizationId: organizationId,
          poolId: pool.id,
          personId: closed.id,
          source: "manual",
          createdAt: new Date(Date.now() + 1000),
        })
        .returning(),
    );
    expect(later.source).toBe("manual");

    const members = await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id);
    expect(members.map((member) => member.personId)).toEqual([closed.id, open.id]);
    expect(members.map((member) => member.source)).toEqual(["manual", "manual"]);
    expect(members.map((member) => member.contacted)).toEqual([false, false]);

    const openCard = members[1]?.card;
    // No grant → the anonymous handle in the name seat (ADR-0200); the
    // facet fields stay — an employer judges the anonymous card.
    expect(openCard?.name).toBe(anonymousHandleOf(open.id));
    expect(members[1]?.identityLevel).toBe("anonymous");
    expect(openCard?.skills).toEqual(["Python", "TensorFlow"]);
    expect(openCard?.intent?.mobility).toBe("actively_looking");
    expect(openCard?.desiredLocations).toEqual(["JP-13"]);
    const closedCard = members[0]?.card;
    // ADR-0084 fail closed: intent absent while openToWork is off.
    expect(closedCard?.intent).toBeUndefined();
    // The card projection never carries contact fields — nor, below a full
    // grant, the real name.
    expect(JSON.stringify(members)).not.toContain("closed@example.com");
    expect(JSON.stringify(members)).not.toContain("Open candidate");
    expect(JSON.stringify(members)).not.toContain("Closed candidate");
  });

  it("listTalentPoolMembers renders the consent fold: full grant → the name, withdrawal → the handle again (ADR-0200)", async () => {
    const pool = await saveTalentPool(t.db, context(), { personId: null }, { name: "Fold test" });
    const person = await seedPerson({ name: "Hana Consent", resume: matchingResume });
    await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });

    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    const opened = await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id);
    expect(opened[0]?.card.name).toBe("Hana Consent");
    expect(opened[0]?.identityLevel).toBe("full");

    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });
    const withdrawn = await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id);
    expect(withdrawn[0]?.card.name).toBe(anonymousHandleOf(person.id));
    expect(withdrawn[0]?.identityLevel).toBe("anonymous");
  });

  it("hides only the card's intent from a deny-listed org and restores it on revoke", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "Refusal check" },
    );
    const person = await seedPerson({ name: "Taro Refused", resume: matchingResume });
    await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });
    const [baseline] = await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id);
    expect(baseline?.card.intent?.mobility).toBe("actively_looking");

    const refusal = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });
    const [denied] = await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id);
    // AC1b: the member row survives with every other card field — only the
    // card's `intent` key goes, indistinguishable from openToWork off.
    const { intent: _hidden, ...cardSansIntent } = baseline?.card ?? {};
    expect(denied).toEqual({ ...baseline, card: cardSansIntent });

    // AC2: revoke restores the exact baseline.
    await revokeCandidateRefusal(t.db, {
      personId: person.id,
      refusalId: refusal.id,
    });
    const [restored] = await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id);
    expect(restored).toEqual(baseline);
  });
});

describe("member, uncontacted, and evaluated aggregates", () => {
  it("members is exact; uncontacted drops when a member gains a scout thread; evaluated = 0 and unevaluated = members", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const sender = await seedPerson({ name: "Recruiter" });
    // The scouting staff member speaks for the company as an admin.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: sender.id, role: "admin" });
    const scoutee = await seedPerson({ name: "Outreach target" });
    const untouched = await seedPerson({ name: "Uncontacted" });
    for (const person of [scoutee, untouched]) {
      await addTalentPoolMember(t.db, context(), {
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      });
    }

    const before = await getTalentPool(t.db, context(), { personId: null }, pool.id);
    expect(before.aggregates).toEqual({
      members: 2,
      uncontacted: 2,
      evaluated: 0,
      unevaluated: 2,
    });

    const job = await seedJob();
    // The received scout (ADR-0135): thread + both participants, the employer's
    // first message, and the job→person verb.
    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      subject: { kind: "job", ref: job.id },
      participants: [
        { personId: scoutee.id, role: "candidate" },
        { personId: sender.id, role: "employer" },
      ],
    });
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: sender.id,
        body: "I saw your profile and wanted to get in touch.",
      },
      "employer",
    );
    await seedEngineExposure(t.db, context(), {
      personToken: scoutee.subjectToken,
      jobId: job.id,
    });
    await recordInterest(t.db, context(), {
      actorToken: sender.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: scoutee.subjectToken,
      jobId: job.id,
    });

    const after = await getTalentPool(t.db, context(), { personId: null }, pool.id);
    expect(after.aggregates).toEqual({
      members: 2,
      uncontacted: 1,
      evaluated: 0,
      unevaluated: 2,
    });

    const listed = await listTalentPools(t.db, context(), { personId: null });
    expect(listed.map((entry) => entry.aggregates)).toEqual([after.aggregates]);

    const members = await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id);
    expect(members.find((m) => m.personId === scoutee.id)?.contacted).toBe(true);
    expect(members.find((m) => m.personId === untouched.id)?.contacted).toBe(false);
  });
});

describe("zero side-signals (spec: pools are invisible working state)", () => {
  it("the full pool lifecycle produces 0 notification_deliveries, 0 interests, 0 impressions", async () => {
    const before = await sideSignalCounts();
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const person = await seedPerson({ resume: matchingResume });
    await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });
    await listTalentPools(t.db, context(), { personId: null });
    await getTalentPool(t.db, context(), { personId: null }, pool.id);
    await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id);
    await addToWatchlist(t.db, context(), person.id);
    await listWatchlistPersonIds(t.db, context());
    await removeFromWatchlist(t.db, context(), person.id);
    await removeTalentPoolMember(t.db, context(), { poolId: pool.id, personId: person.id });
    await deleteTalentPool(t.db, context(), pool.id);
    expect(await sideSignalCounts()).toEqual(before);
    expect(before).toEqual({ deliveries: 0, interests: 0, impressions: 0 });
  });
});

describe("organization isolation (choke-point level)", () => {
  it("pools and members are invisible and unwritable cross-organization", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const person = await seedPerson();
    await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: person.id,
      source: "manual",
    });

    expect(await listTalentPools(t.db, otherContext(), { personId: null })).toEqual([]);
    expect(await listWatchlistPersonIds(t.db, otherContext())).toEqual(new Set());
    await expectRefusal(
      getTalentPool(t.db, otherContext(), { personId: null }, pool.id),
      "pool_not_found",
    );
    await expectRefusal(
      addTalentPoolMember(t.db, otherContext(), {
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      }),
      "pool_not_found",
    );
    await expectRefusal(
      removeTalentPoolMember(t.db, otherContext(), { poolId: pool.id, personId: person.id }),
      "pool_not_found",
    );
    expect(await memberRowCount()).toBe(1);
  });
});

describe("listPoolMembersForViewer shared member composition", () => {
  /** One pool, three members: graded A / comment-only / never evaluated. */
  async function seedEvaluatedPool() {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const graded = await seedPerson({ name: "Evaluated" });
    const commentedOnly = await seedPerson({ name: "Only a comment" });
    const untouched = await seedPerson({ name: "Unevaluated" });
    for (const person of [graded, commentedOnly, untouched]) {
      await addTalentPoolMember(t.db, context(), {
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      });
    }
    await saveCandidateEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        personId: graded.id,
        grade: "A",
      },
    );
    await saveCandidateEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        personId: commentedOnly.id,
        note: "Comment only",
      },
    );
    return { pool, graded, commentedOnly, untouched };
  }

  it("mcp path (no filter, no cap): every member is returned with its evaluation and logged 1:1", async () => {
    const { pool, graded, commentedOnly, untouched } = await seedEvaluatedPool();
    const viewerToken = randomUUID();

    const shown = await listPoolMembersForViewer(
      t.db,
      context(),
      { personId: null },
      {
        poolId: pool.id,
        surface: "mcp:talent-pool",
        viewerToken,
      },
    );
    expect(shown).toHaveLength(3);
    const byPerson = new Map(shown.map((member) => [member.personId, member]));
    expect(byPerson.get(graded.id)?.evaluation?.grade).toBe("A");
    expect(byPerson.get(commentedOnly.id)?.evaluation?.grade).toBeNull();
    expect(byPerson.get(commentedOnly.id)?.evaluation?.note).toBe("Comment only");
    expect(byPerson.get(untouched.id)?.evaluation).toBeNull();

    // Logged ≡ returned, in return order (exposure-or-fail lane).
    const rows = (await t.db.select().from(impressions)).sort((a, b) => a.rank - b.rank);
    expect(rows).toHaveLength(3);
    rows.forEach((row, index) => {
      expect(row.itemRef).toBe(shown[index]?.personToken);
      expect(row.viewerToken).toBe(viewerToken);
      expect(row.surface).toBe("mcp:talent-pool");
      expect(row.rankerVersion).toBe(POOL_MEMBER_RANKER_VERSION);
      expect(row.provenance).toBe("observed");
      expect(row.rank).toBe(index);
    });
  });

  it("web path (filter): only the filtered shown set is returned AND logged", async () => {
    const { pool, graded } = await seedEvaluatedPool();

    const shown = await listPoolMembersForViewer(
      t.db,
      context(),
      { personId: null },
      {
        poolId: pool.id,
        surface: "web:talent-pool",
        viewerToken: randomUUID(),
        filter: "evaluated",
      },
    );
    expect(shown.map((member) => member.personId)).toEqual([graded.id]);

    const rows = await t.db.select().from(impressions);
    expect(rows).toHaveLength(1);
    expect(first(rows).itemRef).toBe(graded.subjectToken);
    expect(first(rows).surface).toBe("web:talent-pool");
  });

  it("skips matching rows only, and logs nothing beyond the last match", async () => {
    const { pool, graded } = await seedEvaluatedPool();
    // Put the excluded row first so that slicing before filtering would skip it.
    await t.db
      .update(talentPoolMembers)
      .set({ createdAt: new Date(0) })
      .where(ne(talentPoolMembers.personId, graded.id));
    const matching = (
      await listTalentPoolMembers(t.db, context(), { personId: null }, pool.id)
    ).filter((m) => m.personId !== graded.id);
    const read = (offset: number) =>
      listPoolMembersForViewer(
        t.db,
        context(),
        { personId: null },
        {
          poolId: pool.id,
          viewerToken: randomUUID(),
          surface: "web:talent-pool",
          filter: "unevaluated",
          offset,
          limit: 1,
        },
      );
    expect(await read(2)).toEqual([]);
    expect(await t.db.select().from(impressions)).toEqual([]);
    const page = await read(1);
    expect(page.map((m) => m.personId)).toEqual([matching[1]?.personId]);
    expect(await t.db.select().from(impressions)).toMatchObject([
      { rank: 0, itemRef: matching[1]?.personToken },
    ]);
  });

  it("rejects the page when the impression writer rejects the viewer token", async () => {
    const { pool } = await seedEvaluatedPool();
    await expect(
      listPoolMembersForViewer(
        t.db,
        context(),
        { personId: null },
        {
          poolId: pool.id,
          viewerToken: "invalid",
          surface: "web:talent-pool",
          offset: 1,
          limit: 1,
        },
      ),
    ).rejects.toThrow(/viewerToken/);
    expect(await t.db.select().from(impressions)).toEqual([]);
  });

  it("web path (limit): the cap applies AFTER the filter and bounds the logged set", async () => {
    const { pool } = await seedEvaluatedPool();

    const shown = await listPoolMembersForViewer(
      t.db,
      context(),
      { personId: null },
      {
        poolId: pool.id,
        surface: "web:talent-pool",
        viewerToken: randomUUID(),
        filter: "all",
        limit: 2,
      },
    );
    expect(shown).toHaveLength(2);
    const rows = await t.db.select().from(impressions);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.itemRef))).toEqual(
      new Set(shown.map((member) => member.personToken)),
    );
  });

  it("pool_not_found (unknown id / cross-organization) refuses and logs ZERO impressions", async () => {
    const { pool } = await seedEvaluatedPool();
    const input = { surface: "web:talent-pool", viewerToken: randomUUID() };
    await expectRefusal(
      listPoolMembersForViewer(
        t.db,
        context(),
        { personId: null },
        { ...input, poolId: randomUUID() },
      ),
      "pool_not_found",
    );
    await expectRefusal(
      listPoolMembersForViewer(
        t.db,
        otherContext(),
        { personId: null },
        { ...input, poolId: pool.id },
      ),
      "pool_not_found",
    );
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});

describe("the assignee-only viewer axis on aggregates, contacted, and per-state counts (ADR-0149)", () => {
  /**
   * One organization, two full members — assignee (the confidential job's
   * sole owner) and stranger (on the roster, not on the job) — and one pool
   * member whose ONLY contact basis is a candidate participation in the
   * assignee-only job's thread.
   */
  async function seedConfidentialContact() {
    const assignee = await seedPerson({ name: "Assigned Employee" });
    const stranger = await seedPerson({ name: "External Staff" });
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: assignee.id, role: "member" },
      { organizationId, personId: stranger.id, role: "member" },
    ]);
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "Confidential project" },
    );
    const candidate = await seedPerson({ name: "Contacted Candidate" });
    await addTalentPoolMember(t.db, context(), {
      poolId: pool.id,
      personId: candidate.id,
      source: "manual",
    });
    const job = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [assignee.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: job.id },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: assignee.id, role: "employer" },
      ],
    });
    return { assignee, stranger, pool, candidate };
  }

  it("aggregates.uncontacted and each row's contacted flag gate per viewer — both candidateThreadParticipationExists compositions (AC4)", async () => {
    const { assignee, stranger, pool, candidate } = await seedConfidentialContact();

    const listedForAssignee = await listTalentPools(t.db, context(), { personId: assignee.id });
    expect(first(listedForAssignee).aggregates).toEqual({
      members: 1,
      uncontacted: 0,
      evaluated: 0,
      unevaluated: 1,
    });
    const listedForStranger = await listTalentPools(t.db, context(), { personId: stranger.id });
    expect(first(listedForStranger).aggregates).toEqual({
      members: 1,
      uncontacted: 1,
      evaluated: 0,
      unevaluated: 1,
    });

    const rowsForAssignee = await listTalentPoolMembers(
      t.db,
      context(),
      { personId: assignee.id },
      pool.id,
    );
    expect(rowsForAssignee.find((m) => m.personId === candidate.id)?.contacted).toBe(true);
    const rowsForStranger = await listTalentPoolMembers(
      t.db,
      context(),
      { personId: stranger.id },
      pool.id,
    );
    expect(rowsForStranger.find((m) => m.personId === candidate.id)?.contacted).toBe(false);
  });

  it("workStateCountsForPool agrees with filtered rows for each viewer despite different visibility (AC3, ruling 2)", async () => {
    const { assignee, stranger, pool } = await seedConfidentialContact();

    for (const [viewerPersonId, expectedInContact] of [
      [assignee.id, 1],
      [stranger.id, 0],
    ] as const) {
      const viewer = { personId: viewerPersonId };
      const counts = await workStateCountsForPool(t.db, context(), viewer, pool.id);
      expect(counts.inContact).toBe(expectedInContact);
      const filtered = await listPoolMembersForViewer(t.db, context(), viewer, {
        poolId: pool.id,
        surface: "web:talent-pool",
        viewerToken: randomUUID(),
        filter: "in_contact",
      });
      // Ruling 2: derive both the count and the rows from one visible thread
      // set, so they agree for THIS viewer — at both values.
      expect(filtered).toHaveLength(counts.inContact);
    }
  });
});
