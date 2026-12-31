import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type GrantJobExternalPublicationInput as GrantInput,
  JOB_POSTING_VERSION,
  type JobPosting,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  hasInterestPairFormation,
  listPersonInterests,
  proposeJobs,
  recordInterest,
} from "./interests";
import {
  grantJobExternalPublication as grant,
  withdrawJobExternalPublication as withdraw,
} from "./job-external-publication";
import type { JobExternalPublicationReference as Reference } from "./job-external-publication-authority";
import { getJobExternalPublication as read } from "./job-external-publication-read";
import {
  getJobPosting,
  saveJobPosting,
  setJobAssigneeOnly,
  unpublishJobPosting,
} from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { CANDIDATE_OR_ENGINE_VIEWER } from "./job-visibility";
import { removeOrgMember } from "./org";
import {
  authorityRefused as authority,
  bootPublicationEdition,
  conflictOn as conflict,
  dbInstant,
  type ExternalPublicationFixture,
  grantInput,
  ORIGINAL_PUBLISHED_AT as ORIGINAL,
  ORIGINAL_PUBLISHED_AT_MICRO as ORIGINAL_MICRO,
  publicationHistory,
  publicationReference,
  publicationTables,
  refusedWith as refused,
  refuseWithoutWrite,
  seedExternalPublication,
} from "./testing/external-publication-fixture";
import {
  APP_TABLES,
  createTestDb,
  first,
  seedEngineExposure,
  seedJob,
  truncateAll,
  type TestDb,
} from "./testing/harness";
import { observe, pair, until } from "./testing/lock-race";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

let t: TestDb;
let fixture: ExternalPublicationFixture;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await restoreCommunityEdition();
  await t?.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  fixture = await seedExternalPublication(t);
  await bootPublicationEdition(fixture);
});
const ref = (kind: Reference["kind"], patch: Partial<Reference> = {}) =>
  publicationReference(fixture, kind, patch);
const input = (patch: Partial<GrantInput> = {}) => grantInput(fixture, patch);
const viewer = (personId: string | null = fixture.staff.id) => ({
  side: "staff" as const,
  personId,
});
const context = () => ({ organizationId: fixture.org });
const tables = () => publicationTables(t);
const history = () => publicationHistory(t);
const refuse = (work: () => Promise<unknown>, expected: Record<string, unknown> | RegExp) =>
  refuseWithoutWrite(t, work, expected);
const withdrawal = (expectedPermissionVersion: number) => ({
  jobId: fixture.published,
  expectedPermissionVersion,
});
/** Every statutory publish item met, so a save while published passes the gate (the job-posting suite's fixture). */
const publishable: JobPosting = {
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
};

/**
 * The first connection holds its transaction open on the latch after `work`;
 * `competitor` runs on the second one and must reach a lock (`blocked`). Both
 * results come back settled, never as unhandled rejections.
 */
async function race<A, B>(
  work: (tx: Transaction) => Promise<A>,
  competitor: (db: AnyDb) => Promise<B>,
  beforeRelease: () => Promise<void> = async () => {},
) {
  let held: { value: A | undefined; error: unknown } | undefined;
  let competed: { value: B | undefined; error: unknown } | undefined;
  await pair(t, async (a, b, blocked, hold, jobs) => {
    let entered = false;
    let settled: unknown;
    const one = observe(
      jobs,
      withTransaction(a, async (tx) => {
        const value = await work(tx);
        entered = true;
        await hold.wait();
        return value;
      }),
    );
    void one.then((outcome) => {
      settled = outcome.error ?? new Error("the held transaction ended before the latch");
    });
    await until(async () => entered || settled !== undefined);
    if (settled !== undefined) throw settled;
    const two = observe(jobs, competitor(b));
    await blocked();
    await beforeRelease();
    hold.release();
    held = await one;
    competed = await two;
  });
  if (held === undefined || competed === undefined) throw new Error("race did not settle");
  return { held, competed };
}

it("C4: two grants at one version — the waiter conflicts; grant/withdraw in both orders", async () => {
  const before = await dbInstant(t, "0 seconds");
  const { held, competed } = await race(
    (tx) => grant(tx, ref("ui"), input()),
    (db) => grant(db, ref("api"), input()),
  );
  expect(held.error).toBeUndefined();
  expect(competed.error).toMatchObject(conflict("permission", 0, 1));
  expect(await history()).toHaveLength(1);
  const { changedAt } = first(
    (
      await t.db.execute<{ changedAt: string }>(
        sql`SELECT to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "changedAt"
        FROM job_external_publication_changes`,
      )
    ).rows,
  );
  // The history instant is the write's own clock, not the transaction start before the wait.
  expect(changedAt > before).toBe(true);
  const late = await race(
    (tx) => withdraw(tx, ref("ui"), withdrawal(1)),
    (db) => grant(db, ref("oauth"), input({ expectedPermissionVersion: 1 })),
  );
  expect(late.held.error).toBeUndefined();
  expect(late.competed.error).toMatchObject(conflict("permission", 1, 2));
  expect(await read(t.db, context(), viewer(), fixture.published)).toMatchObject({
    version: 2,
    permissionStatus: "not-permitted",
  });
  const regrant = await grant(t.db, ref("ui"), input({ expectedPermissionVersion: 2 }));
  expect(regrant.permission.version).toBe(3);
  const early = await race(
    (tx) => grant(tx, ref("ui"), input({ expectedPermissionVersion: 3 })),
    (db) => withdraw(db, ref("api"), withdrawal(3)),
  );
  // The identical re-grant is a no-op (version 3 stands), so the waiting withdrawal succeeds.
  expect(early.held.value).toMatchObject({ changed: false });
  expect(early.competed.value).toMatchObject({ changed: true, permission: { version: 4 } });
  expect(await history()).toHaveLength(4);
});

it("C3/C7: visibility is re-read after the job wait — assignee-only and re-assignment", async () => {
  await t.db.execute(sql`INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
    VALUES (${fixture.org}, ${fixture.published}, ${fixture.owner}, 'owner')`);
  const hidden = await race(
    (tx) =>
      setJobAssigneeOnly(tx, context(), {
        jobId: fixture.published,
        assigneeOnly: true,
        actorPersonId: fixture.owner,
      }),
    (db) => grant(db, ref("ui"), input()),
  );
  expect(hidden.held.error).toBeUndefined();
  expect(hidden.competed.error).toMatchObject(refused("job_not_found"));
  expect(await tables()).toEqual({ permissions: [], changes: [] });
  // Re-assignment holds a KEY SHARE on the jobs row: the owner's grant waits, then re-reads.
  // The module now binds the key to the owner.
  await bootPublicationEdition(fixture, { boundTo: fixture.owner });
  const owner = ref("api", { personId: fixture.owner });
  const reassigned = await race(
    (tx) =>
      saveJobPeople(tx, context(), {
        jobId: fixture.confidential,
        people: { owners: [fixture.admin.id], interviewers: [] },
        actorPersonId: fixture.owner,
      }),
    (db) => grant(db, owner, input({ jobId: fixture.confidential })),
  );
  expect(reassigned.held.error).toBeUndefined();
  expect(reassigned.competed.error).toMatchObject(refused("job_not_found"));
  expect(await tables()).toEqual({ permissions: [], changes: [] });
  const reversed = await race(
    (tx) => grant(tx, owner, input({ jobId: fixture.published })),
    (db) =>
      saveJobPeople(db, context(), {
        jobId: fixture.published,
        people: { owners: [fixture.owner, fixture.admin.id], interviewers: [] },
        actorPersonId: fixture.owner,
      }),
  );
  expect(reversed.held.error).toBeUndefined();
  expect(reversed.competed.error).toBeUndefined();
  expect(await history()).toHaveLength(1);
});

it("C4/C7: posting saves and market stops are judged after the wait; withdrawal ignores both", async () => {
  const job = randomUUID();
  const posting = JSON.stringify(publishable);
  await t.db.execute(sql`INSERT INTO jobs (id, organization_id, title, posting, published_at)
    VALUES (${job}, ${fixture.org}, ${publishable.title}, ${posting}::jsonb, statement_timestamp())`);
  await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
    VALUES (${fixture.org}, ${job}, 1, ${posting}::jsonb)`);
  const edited = await race(
    (tx) =>
      saveJobPosting(tx, context(), viewer(), {
        jobId: job,
        expectedVersion: 1,
        posting: { ...publishable, description: "Help build it, edited." },
      }),
    (db) => grant(db, ref("ui"), input({ jobId: job })),
  );
  expect(edited.held.error).toBeUndefined();
  expect(edited.competed.error).toMatchObject(conflict("posting", 1, 2));
  const granted = await grant(t.db, ref("ui"), input({ jobId: job, expectedPostingVersion: 2 }));
  expect(granted.permission.version).toBe(1);
  const stopped = await race(
    (tx) => unpublishJobPosting(tx, context(), viewer(), { jobId: job, expectedVersion: 2 }),
    (db) =>
      grant(
        db,
        ref("api"),
        input({ jobId: job, expectedPermissionVersion: 1, expectedPostingVersion: 2 }),
      ),
  );
  expect(stopped.held.error).toBeUndefined();
  expect(stopped.competed.error).toMatchObject(refused("job_not_published"));
  const withdrawn = await withdraw(t.db, ref("ui"), { jobId: job, expectedPermissionVersion: 1 });
  expect(withdrawn.permission).toMatchObject({ version: 2, stopReason: "withdrawn" });
  expect((await history()).map((row) => [row.operation, row.postingVersion])).toEqual([
    ["grant", 2],
    ["withdraw", 2],
  ]);
});

// One flow-level row: the per-kind sweep of the revoke/remove race is the
// authority helper's own (job-external-publication-authority, A3).
it("C7: remove vs ui grant in both commit orders — the later commit loses", async () => {
  const kind = "ui";
  const revoke = (db: AnyDb) => removeOrgMember(db, context(), { personId: fixture.staff.id });
  const writeFirst = await race(
    (tx) => grant(tx, ref(kind), input()),
    (db) => revoke(db),
  );
  expect(writeFirst.held.error).toBeUndefined();
  expect(writeFirst.competed.error).toBeUndefined();
  expect(await history()).toHaveLength(1);
  await refuse(() => withdraw(t.db, ref(kind), withdrawal(1)), authority);
  await truncateAll(t.db);
  fixture = await seedExternalPublication(t);
  const revokeFirst = await race(
    (tx) => revoke(tx),
    (db) => grant(db, ref(kind), input()),
  );
  expect(revokeFirst.held.error).toBeUndefined();
  expect(revokeFirst.competed.error).toMatchObject(authority);
  expect(await tables()).toEqual({ permissions: [], changes: [] });
});

it("C7: an expiry reached while waiting for the job is judged by the DB clock", async () => {
  // The key's own expiry is the module's to judge; the grant's
  // validThrough stays the core's, on the database clock.
  const validThrough = await dbInstant(t, "700 milliseconds");
  const deadline = validThrough;
  // The grant is issued while everything is still valid, reaches the jobs lock, and the
  // expiry passes on the DB clock during that wait.
  const { held, competed } = await race(
    async (tx) => {
      await tx.execute(sql`SELECT id FROM jobs WHERE id = ${fixture.published} FOR UPDATE`);
    },
    (db) => grant(db, ref("api"), input({ validThrough })),
    () => until(async () => (await dbInstant(t, "0 seconds")) > deadline),
  );
  expect(held.error).toBeUndefined();
  expect(competed.error).toMatchObject(refused("invalid_instant"));
  expect(await tables()).toEqual({ permissions: [], changes: [] });
});

it("C8: the market half — candidate reads, the pair, queue and billing are untouched by grant/withdraw", async () => {
  const candidate = { id: randomUUID(), subjectToken: randomUUID() };
  await t.db.execute(sql`INSERT INTO persons (id, subject_token, name, resume) VALUES
    (${candidate.id}, ${candidate.subjectToken}, 'candidate',
     '{"schemaVersion":"3.0.0","basics":{"name":"candidate"},"work":[{"name":"Acme","position":"Developer"}],"desiredLocations":["JP-13"],"mobility":"open_to_move","openToWork":true}')`);
  const job = await seedJob(t.db, fixture.org, { publishedAt: new Date() });
  await t.db.execute(
    sql`INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES (${fixture.org}, ${job}, 1, '{}')`,
  );
  await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId: job });
  const proposed = await proposeJobs(t.db, context(), {
    actorToken: fixture.staff.subjectToken,
    personToken: candidate.subjectToken,
    jobIds: [job],
    viewer: viewer(),
  });
  expect(proposed.jobs[0]?.state).toBe("waiting");
  const answered = await recordInterest(t.db, context(), {
    actorToken: candidate.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidate.subjectToken,
    jobId: job,
  });
  expect(answered.state.mutual).toBe(true);
  const untouched = APP_TABLES.filter(
    (name) => name !== "job_external_publications" && name !== "job_external_publication_changes",
  );
  const world = async () => ({
    rows: await Promise.all(
      [...untouched, "graphile_worker._private_jobs"].map(
        async (name) =>
          (
            await t.db.execute(
              sql.raw(
                `SELECT row_to_json(r)::text AS row FROM ${name} r ORDER BY row_to_json(r)::text`,
              ),
            )
          ).rows,
      ),
    ),
    posting: await getJobPosting(t.db, null, CANDIDATE_OR_ENGINE_VIEWER, job),
    interests: await listPersonInterests(t.db, candidate.id),
    pair: await hasInterestPairFormation(t.db, context(), {
      jobId: job,
      personToken: candidate.subjectToken,
    }),
  });
  const before = await world();
  expect(before.pair).toBe(true);
  expect(before.posting?.publishedAt).not.toBeNull();
  await grant(t.db, ref("ui"), input({ jobId: job }));
  expect(await world()).toEqual(before);
  await withdraw(t.db, ref("api"), { jobId: job, expectedPermissionVersion: 1 });
  expect(await world()).toEqual(before);
  // No new refusal condition: an unpermitted organization still proposes and the pair still forms.
  const other = await seedJob(t.db, fixture.org, { publishedAt: new Date(), title: "Second" });
  const again = await proposeJobs(t.db, context(), {
    actorToken: fixture.staff.subjectToken,
    personToken: candidate.subjectToken,
    jobIds: [other],
    viewer: viewer(),
  });
  expect(again.jobs[0]?.state).toBe("waiting");
});

it("C4: the whole input parses first; drafts, stale versions and bad instants refuse", async () => {
  for (const patch of [
    { extra: 1 } as unknown as Partial<GrantInput>,
    { policyVersion: 2 as unknown as 1 },
    { expectedPermissionVersion: -1 },
    { expectedPostingVersion: 0 },
    { originalPublishedAt: "yesterday" },
    { validThrough: "2026-09-01" },
  ]) {
    await refuse(() => grant(t.db, ref("ui"), input(patch)), /./);
  }
  await refuse(
    () =>
      withdraw(t.db, ref("ui"), {
        jobId: fixture.published,
        expectedPermissionVersion: 0,
        extra: 1,
      } as never),
    /./,
  );
  await refuse(
    () => grant(t.db, ref("ui"), input({ jobId: fixture.draft })),
    refused("job_not_published"),
  );
  await refuse(
    () => grant(t.db, ref("ui"), input({ expectedPostingVersion: 2 })),
    conflict("posting", 2, 1),
  );
  await refuse(
    () => grant(t.db, ref("ui"), input({ expectedPermissionVersion: 1 })),
    conflict("permission", 1, 0),
  );
  await refuse(
    () => withdraw(t.db, ref("ui"), { jobId: fixture.published, expectedPermissionVersion: 1 }),
    conflict("permission", 1, 0),
  );
  for (const patch of [
    { validThrough: await dbInstant(t, "0 seconds") },
    { validThrough: await dbInstant(t, "-1 hour") },
    { originalPublishedAt: await dbInstant(t, "1 hour") },
  ]) {
    await refuse(() => grant(t.db, ref("ui"), input(patch)), refused("invalid_instant"));
  }
  await grant(t.db, ref("ui"), input());
  await refuse(() => grant(t.db, ref("ui"), input()), conflict("permission", 0, 1));
});

it("C4: identical values are a no-op; a posting change, a spelling or a withdrawal are not", async () => {
  await grant(t.db, ref("ui"), input());
  const again = await grant(t.db, ref("api"), input({ expectedPermissionVersion: 1 }));
  expect(again).toMatchObject({ changed: false, permission: { version: 1 } });
  // Same instant, another offset spelling: still the same stored value.
  const spelled = await grant(
    t.db,
    ref("oauth"),
    input({ expectedPermissionVersion: 1, originalPublishedAt: "2026-09-01T09:00:00+09:00" }),
  );
  expect(spelled).toMatchObject({ changed: false, permission: { version: 1 } });
  expect(await history()).toHaveLength(1);
  await refuse(
    () =>
      grant(
        t.db,
        ref("ui"),
        input({ expectedPermissionVersion: 1, originalPublishedAt: "2026-09-02T00:00:00Z" }),
      ),
    refused("original_date_changed"),
  );
  await t.db.execute(
    sql`INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES (${fixture.org}, ${fixture.published}, 2, '{"edited":true}')`,
  );
  await refuse(
    () => grant(t.db, ref("ui"), input({ expectedPermissionVersion: 1 })),
    conflict("posting", 1, 2),
  );
  const regrant = await grant(
    t.db,
    ref("ui"),
    input({ expectedPermissionVersion: 1, expectedPostingVersion: 2 }),
  );
  expect(regrant).toMatchObject({ changed: true, permission: { version: 2 } });
  expect((await history()).map((row) => [row.version, row.postingVersion])).toEqual([
    [1, 1],
    [2, 2],
  ]);
  const withdrawn = await withdraw(t.db, ref("ui"), {
    jobId: fixture.published,
    expectedPermissionVersion: 2,
  });
  expect(withdrawn.permission.version).toBe(3);
  const repeat = await withdraw(t.db, ref("ui"), {
    jobId: fixture.published,
    expectedPermissionVersion: 3,
  });
  expect(repeat).toMatchObject({ changed: false, permission: { version: 3 } });
  // A grant that lost the race to the withdrawal cannot re-enable publication.
  await refuse(
    () =>
      grant(t.db, ref("ui"), input({ expectedPermissionVersion: 2, expectedPostingVersion: 2 })),
    conflict("permission", 2, 3),
  );
  expect(
    await read(t.db, { organizationId: fixture.org }, viewer(), fixture.published),
  ).toMatchObject({
    permissionStatus: "not-permitted",
    version: 3,
  });
  expect(await history()).toHaveLength(3);
});

it("C4: withdrawing an unpermitted job creates no row; the int4 ceiling refuses only real changes", async () => {
  const noop = await withdraw(t.db, ref("ui"), {
    jobId: fixture.published,
    expectedPermissionVersion: 0,
  });
  expect(noop).toMatchObject({ changed: false, permission: { version: 0, mode: "market-only" } });
  expect(await tables()).toEqual({ permissions: [], changes: [] });
  await grant(t.db, ref("ui"), input());
  await t.db.execute(sql`UPDATE job_external_publications SET version = 2147483647`);
  await refuse(
    () =>
      withdraw(t.db, ref("ui"), {
        jobId: fixture.published,
        expectedPermissionVersion: 2147483647,
      }),
    refused("version_ceiling"),
  );
  const farther = await dbInstant(t, "2 years");
  await refuse(
    () =>
      grant(
        t.db,
        ref("ui"),
        input({ expectedPermissionVersion: 2147483647, validThrough: farther }),
      ),
    refused("version_ceiling"),
  );
  await t.db.execute(
    sql`UPDATE job_external_publications SET mode = 'market-only', stop_reason = 'withdrawn'`,
  );
  const atCeiling = await withdraw(t.db, ref("ui"), {
    jobId: fixture.published,
    expectedPermissionVersion: 2147483647,
  });
  expect(atCeiling).toMatchObject({ changed: false, permission: { version: 2147483647 } });
});

it("C6: withdrawal and re-grant keep the employer's original date and the delivery instants", async () => {
  const before = await dbInstant(t, "0 seconds");
  await grant(t.db, ref("ui"), input());
  await t.db.execute(sql`UPDATE job_external_publications
    SET first_published_at = ${ORIGINAL}::timestamptz + interval '1 day', content_updated_at = ${ORIGINAL}::timestamptz + interval '2 days'`);
  const withdrawn = await withdraw(t.db, ref("ui"), {
    jobId: fixture.published,
    expectedPermissionVersion: 1,
  });
  expect(withdrawn.permission).toMatchObject({
    originalPublishedAt: ORIGINAL_MICRO,
    firstPublishedAt: "2026-09-02T00:00:00.000000Z",
    contentUpdatedAt: "2026-09-03T00:00:00.000000Z",
    validThrough: fixture.validThrough,
    policyVersion: 1,
  });
  const later = await dbInstant(t, "2 years");
  const regrant = await grant(
    t.db,
    ref("ui"),
    input({ expectedPermissionVersion: 2, validThrough: later }),
  );
  expect(regrant.permission).toMatchObject({
    version: 3,
    originalPublishedAt: ORIGINAL_MICRO,
    firstPublishedAt: "2026-09-02T00:00:00.000000Z",
    contentUpdatedAt: "2026-09-03T00:00:00.000000Z",
    validThrough: later,
    stopReason: null,
    permissionStatus: "permitted",
  });
  const instants = (
    await t.db.execute<{ at: string }>(
      sql`SELECT to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
        FROM job_external_publication_changes ORDER BY version`,
    )
  ).rows.map((row) => row.at);
  expect(instants).toHaveLength(3);
  for (const at of instants) {
    expect(at > before).toBe(true);
    expect(at).not.toBe(ORIGINAL_MICRO);
    expect(at).not.toBe(later);
  }
});

it("C7: a fresh read reflects a committed withdrawal and a reached expiry without a worker", async () => {
  const context = { organizationId: fixture.org };
  await grant(t.db, ref("ui"), input({ validThrough: await dbInstant(t, "1500 milliseconds") }));
  expect(await read(t.db, context, viewer(), fixture.published)).toMatchObject({
    permissionStatus: "permitted",
  });
  const deadline = Date.now() + 8000;
  while ((await read(t.db, context, viewer(), fixture.published))?.permissionStatus !== "expired") {
    if (Date.now() > deadline) throw new Error("expiry never observed");
    await sleep(50);
  }
  await withdraw(t.db, ref("ui"), { jobId: fixture.published, expectedPermissionVersion: 1 });
  expect(await read(t.db, context, viewer(), fixture.published)).toMatchObject({
    permissionStatus: "not-permitted",
    stopReason: "withdrawn",
    version: 2,
  });
});
