import { randomUUID } from "node:crypto";
import {
  type GrantJobExternalPublicationInput as GrantInput,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobExternalPublicationReadiness,
  jobPostingPublishReadiness,
  jobPostingSchema,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  grantJobExternalPublication as grant,
  withdrawJobExternalPublication as withdraw,
} from "./job-external-publication";
import type { JobExternalPublicationReference as Reference } from "./job-external-publication-authority";
import { getJobExternalPublication as read } from "./job-external-publication-read";
import { orgMemberships } from "./schema";
import {
  authorityRefused as authority,
  bootPublicationEdition,
  type ExternalPublicationFixture,
  grantInput,
  ORIGINAL_PUBLISHED_AT_MICRO as ORIGINAL_MICRO,
  publicationHistory,
  publicationReference,
  publicationTables,
  REFERENCE_KINDS as kinds,
  refusedWith as refused,
  refuseWithoutWrite,
  seedExternalPublication,
} from "./testing/external-publication-fixture";
import { createTestDb, truncateAll, type TestDb } from "./testing/harness";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import { type AnyDb, withTransaction } from "./transaction";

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
const history = () => publicationHistory(t);
const refuse = (work: () => Promise<unknown>, expected: Record<string, unknown> | RegExp) =>
  refuseWithoutWrite(t, work, expected);
/** Every statutory market publish item met, no employer address and no contact. */
const marketPublishable: JobPosting = {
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

it("an indexable grant on a market-published posting with neither address nor contact succeeds as before, and the stored body's external readiness reads false — permission and content are independent axes", async () => {
  const job = randomUUID();
  const posting = JSON.stringify(marketPublishable);
  await t.db.execute(sql`INSERT INTO jobs (id, organization_id, title, posting, published_at)
    VALUES (${job}, ${fixture.org}, ${marketPublishable.title}, ${posting}::jsonb, statement_timestamp())`);
  await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
    VALUES (${fixture.org}, ${job}, 1, ${posting}::jsonb)`);
  const granted = await grant(t.db, ref("ui"), input({ jobId: job }));
  expect(granted.permission).toMatchObject({ mode: "indexable", permissionStatus: "permitted" });
  expect(await read(t.db, { organizationId: fixture.org }, viewer(), job)).toMatchObject({
    permissionStatus: "permitted",
  });
  const [row] = (
    await t.db.execute<{ posting: unknown }>(sql`SELECT posting FROM jobs WHERE id = ${job}`)
  ).rows;
  const stored = jobPostingSchema.parse(row?.posting);
  expect(jobPostingPublishReadiness(stored).ready).toBe(true);
  const readiness = jobExternalPublicationReadiness(stored);
  expect(readiness.ready).toBe(false);
  expect(readiness.items.filter((item) => !item.met).map((item) => item.id)).toEqual([
    "employer_address",
    "employer_contact",
  ]);
});

it.each(kinds)("C2: %s grants and withdraws with distinct nonsecret attribution", async (kind) => {
  const granted = await grant(t.db, ref(kind), input());
  expect(granted).toEqual({
    changed: true,
    permission: {
      jobId: fixture.published,
      organizationId: fixture.org,
      mode: "indexable",
      version: 1,
      policyVersion: 1,
      originalPublishedAt: ORIGINAL_MICRO,
      firstPublishedAt: null,
      contentUpdatedAt: null,
      validThrough: fixture.validThrough,
      stopReason: null,
      permissionStatus: "permitted",
      evaluatedAt: expect.stringMatching(/Z$/),
    },
  });
  const withdrawn = await withdraw(t.db, ref(kind), {
    jobId: fixture.published,
    expectedPermissionVersion: 1,
  });
  expect(withdrawn.changed).toBe(true);
  expect(withdrawn.permission).toMatchObject({
    mode: "market-only",
    version: 2,
    policyVersion: 1,
    originalPublishedAt: ORIGINAL_MICRO,
    validThrough: fixture.validThrough,
    stopReason: "withdrawn",
    permissionStatus: "not-permitted",
  });
  const attribution = {
    subjectToken: fixture.staff.subjectToken,
    actorKind: kind,
    credentialId: kind === "ui" ? null : kind === "api" ? fixture.key : fixture.token,
    clientId: kind === "oauth" ? fixture.client : null,
  };
  expect(await history()).toEqual([
    { version: 1, postingVersion: 1, policyVersion: 1, operation: "grant", ...attribution },
    { version: 2, postingVersion: 1, policyVersion: 1, operation: "withdraw", ...attribution },
  ]);
});

it("C2: admin and member have identical authority; each change keeps its own actor", async () => {
  await t.db
    .update(orgMemberships)
    .set({ role: "admin" })
    .where(eq(orgMemberships.id, fixture.seat));
  await grant(t.db, ref("ui"), input());
  await bootPublicationEdition(fixture, { boundTo: fixture.admin.id });
  await withdraw(t.db, ref("api", { personId: fixture.admin.id }), {
    jobId: fixture.published,
    expectedPermissionVersion: 1,
  });
  expect((await history()).map((row) => [row.actorKind, row.subjectToken])).toEqual([
    ["ui", fixture.staff.subjectToken],
    ["api", fixture.admin.subjectToken],
  ]);
});

it.each(kinds)(
  "C3: %s refuses invisible jobs and lost authority with zero writes",
  async (kind) => {
    for (const jobId of [fixture.foreign, randomUUID(), fixture.confidential]) {
      await refuse(() => grant(t.db, ref(kind), input({ jobId })), refused("job_not_found"));
      await refuse(
        () => withdraw(t.db, ref(kind), { jobId, expectedPermissionVersion: 0 }),
        refused("job_not_found"),
      );
    }
    await refuse(() => grant(t.db, ref(kind), input({ jobId: "not-a-uuid" })), /Invalid/);
    await refuse(
      () => grant(t.db, ref(kind, { organizationId: fixture.other }), input()),
      authority,
    );
  },
);

it("C3: an expired token and a key the module refuses refuse; unbound keys keep the null viewer", async () => {
  // The key row's own states (revoked, expired, read-only) are the module's
  // to judge; here the module knows another key and refuses this one.
  await bootPublicationEdition({ ...fixture, key: randomUUID() });
  await refuse(() => grant(t.db, ref("api"), input()), authority);
  await bootPublicationEdition(fixture);
  await t.db.execute(
    sql`UPDATE staff_auth_oauth_access_tokens SET expires_at = clock_timestamp() WHERE id = ${fixture.token}`,
  );
  await refuse(() => grant(t.db, ref("oauth"), input()), authority);
  await bootPublicationEdition(fixture, { boundTo: null });
  await refuse(
    () => grant(t.db, ref("api"), input({ jobId: fixture.confidential })),
    refused("job_not_found"),
  );
  expect((await grant(t.db, ref("api"), input())).permission.version).toBe(1);
  expect(
    await read(t.db, { organizationId: fixture.org }, viewer(null), fixture.published),
  ).toMatchObject({
    mode: "indexable",
    version: 1,
  });
});

it("C3: a confidential job answers only its assignees and the escheat window", async () => {
  const job = fixture.confidential;
  await t.db.execute(sql`INSERT INTO staff_auth_users (id, organization_id, person_id, name, email)
    VALUES (${randomUUID()}, ${fixture.org}, ${fixture.admin.id}, 'admin', 'admin@example.com')`);
  const admin = {
    organizationId: fixture.org,
    personId: fixture.admin.id,
    kind: "ui" as const,
    userId: "",
  };
  const [adminUser] = (
    await t.db.execute<{ id: string }>(
      sql`SELECT id FROM staff_auth_users WHERE person_id = ${fixture.admin.id}`,
    )
  ).rows;
  admin.userId = adminUser?.id ?? "";
  await refuse(() => grant(t.db, admin, input({ jobId: job })), refused("job_not_found"));
  await bootPublicationEdition(fixture, { boundTo: fixture.owner });
  const byOwner = await grant(t.db, ref("api", { personId: fixture.owner }), input({ jobId: job }));
  expect(byOwner.permission).toMatchObject({ jobId: job, version: 1, mode: "indexable" });
  // Every assignee departed: the admin's escheat window opens for the withdrawal.
  await t.db.execute(sql`DELETE FROM org_memberships WHERE person_id = ${fixture.owner}`);
  const byAdmin = await withdraw(t.db, admin, { jobId: job, expectedPermissionVersion: 1 });
  expect(byAdmin.permission).toMatchObject({ version: 2, stopReason: "withdrawn" });
});

it("C5: a failed history row or an outer rollback returns the permission; one version is one row", async () => {
  await t.db.execute(sql`CREATE FUNCTION fixture_refuse_history() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'fixture history failure'; END $$`);
  await t.db.execute(sql`CREATE TRIGGER fixture_refuse_history BEFORE INSERT ON job_external_publication_changes
    FOR EACH ROW EXECUTE FUNCTION fixture_refuse_history()`);
  try {
    await refuse(() => grant(t.db, ref("ui"), input()), {
      cause: { message: expect.stringMatching(/fixture history failure/) },
    });
  } finally {
    await t.db.execute(
      sql`DROP TRIGGER fixture_refuse_history ON job_external_publication_changes`,
    );
    await t.db.execute(sql`DROP FUNCTION fixture_refuse_history()`);
  }
  const failure = new Error("outer rollback");
  await expect(
    withTransaction(t.db as AnyDb, async (tx) => {
      const inner = await grant(tx, ref("ui"), input());
      expect(inner.permission.version).toBe(1);
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(await publicationTables(t)).toEqual({ permissions: [], changes: [] });
  await grant(t.db, ref("ui"), input());
  await withdraw(t.db, ref("api"), { jobId: fixture.published, expectedPermissionVersion: 1 });
  await grant(t.db, ref("oauth"), input({ expectedPermissionVersion: 2 }));
  const [state] = (
    await t.db.execute<{ version: number; rows: number; distinct: number }>(
      sql`SELECT p.version, count(c.*)::int AS rows, count(DISTINCT c.version)::int AS distinct
        FROM job_external_publications p LEFT JOIN job_external_publication_changes c ON c.job_id = p.job_id
        GROUP BY p.version`,
    )
  ).rows;
  expect(state).toEqual({ version: 3, rows: 3, distinct: 3 });
});
