import { randomUUID } from "node:crypto";
import {
  JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
  jobExternalPublicationModeSchema,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  jobExternalPublicationChanges,
  jobExternalPublications as permissions,
  jobs,
  organizations,
} from "./schema";
import { createTestDb, first, truncateAll, type TestDb } from "./testing/harness";

let t: TestDb;
let org: string;
let other: string;
let job: string;
let second: string;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  [org, other] = (
    await t.db
      .insert(organizations)
      .values([{ name: "owner" }, { name: "other" }])
      .returning()
  ).map((row) => row.id) as [string, string];
  const rows = await t.db.execute(sql`INSERT INTO jobs(organization_id,title,posting)
    VALUES (${org},'one','{}'),(${org},'two','{}') RETURNING id`);
  [job, second] = rows.rows.map((row) => row.id) as [string, string];
});
const insert = (values: Partial<typeof permissions.$inferInsert> = {}) =>
  t.db
    .insert(permissions)
    .values({ organizationId: org, jobId: job, ...values })
    .returning();

it("requires real matching owners and a unique permission per job", async () => {
  for (const patch of [
    { organizationId: other },
    { organizationId: randomUUID() },
    { jobId: randomUUID() },
  ]) {
    await expect(insert(patch)).rejects.toThrow();
  }
  for (const column of ["job_id", "organization_id", "mode", "version"]) {
    await expect(
      t.db.execute(
        sql.raw(`INSERT INTO job_external_publications(job_id,organization_id,mode,version)
      VALUES (${column === "job_id" ? "NULL" : `'${job}'`},${column === "organization_id" ? "NULL" : `'${org}'`},${column === "mode" ? "NULL" : "'market-only'"},${column === "version" ? "NULL" : "0"})`),
      ),
    ).rejects.toThrow();
  }
  await insert();
  await expect(insert()).rejects.toThrow();
});

it("enforces closed vocabulary, SQL integer range and explicit indexable requiredness", async () => {
  for (const value of [-1, 2147483648]) await expect(insert({ version: value })).rejects.toThrow();
  await expect(insert({ policyVersion: 2 })).rejects.toThrow();
  await expect(
    t.db.execute(
      sql`INSERT INTO job_external_publications(job_id,organization_id,mode) VALUES (${job},${org},'share-only')`,
    ),
  ).rejects.toThrow();
  await expect(
    t.db.execute(
      sql`INSERT INTO job_external_publications(job_id,organization_id,stop_reason) VALUES (${job},${org},'expired')`,
    ),
  ).rejects.toThrow();
  const valid = {
    mode: "indexable" as const,
    policyVersion: JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
    originalPublishedAt: new Date(1000),
    validThrough: new Date(4000),
  };
  for (const column of ["policyVersion", "originalPublishedAt", "validThrough"] as const) {
    await expect(insert({ ...valid, [column]: null })).rejects.toThrow();
  }
  expect(jobExternalPublicationModeSchema.options).toEqual(["market-only", "indexable"]);
  for (const version of [0, 2147483647]) {
    expect(first(await insert({ ...valid, version })).version).toBe(version);
    await t.db.delete(permissions);
  }
});

it("round-trips independent date/reason facts and cascades only the deleted job", async () => {
  const facts = {
    originalPublishedAt: new Date(1000),
    firstPublishedAt: new Date(2000),
    contentUpdatedAt: new Date(3000),
    validThrough: new Date(4000),
    stopReason: "withdrawn" as const,
  };
  const before = first(await insert({ ...facts, policyVersion: 1, version: 4 }));
  expect(before).toMatchObject(facts);
  const retained = first(await insert({ jobId: second, version: 4 }));
  expect(retained).toMatchObject({
    mode: "market-only",
    originalPublishedAt: null,
    firstPublishedAt: null,
    contentUpdatedAt: null,
    validThrough: null,
    stopReason: null,
  });
  await t.db.delete(jobs).where(eq(jobs.id, job));
  expect(await t.db.select().from(permissions)).toEqual([retained]);
  await t.db.delete(organizations).where(eq(organizations.id, org));
  expect(await t.db.select().from(permissions)).toEqual([]);
});

const history = (patch: Record<string, unknown> = {}) => {
  const change = {
    job: job,
    org: org,
    version: 1,
    posting: 1,
    policy: 1,
    operation: "grant",
    subject: randomUUID(),
    kind: "ui",
    credential: null,
    client: null,
    ...patch,
  };
  return t.db.execute(sql`INSERT INTO job_external_publication_changes
    (job_id,organization_id,version,posting_version,policy_version,operation,subject_token,actor_kind,credential_id,client_id)
    VALUES (${change.job},${change.org},${change.version},${change.posting},${change.policy},${change.operation},${change.subject},${change.kind},${change.credential},${change.client}) RETURNING *`);
};
it("requires owned, versioned, unique history and a known policy and operation", async () => {
  for (const patch of [
    { org: other },
    { org: randomUUID() },
    { job: randomUUID() },
    { version: 0 },
    { version: -1 },
    { version: 2147483648 },
    { posting: 0 },
    { posting: -1 },
    { posting: 2147483648 },
    { policy: 2 },
    { operation: "update" },
  ]) {
    await expect(history(patch)).rejects.toThrow();
  }
  for (const key of [
    "job",
    "org",
    "version",
    "posting",
    "policy",
    "operation",
    "subject",
    "kind",
  ]) {
    await expect(history({ [key]: null })).rejects.toThrow();
  }
  const before = first((await history()).rows);
  const typed = first(await t.db.select().from(jobExternalPublicationChanges));
  expect(typed.id).toBe(before.id);
  expect(typed.changedAt).toBeInstanceOf(Date);
  for (const column of ["id", "changed_at"]) {
    await expect(
      t.db.execute(sql.raw(`UPDATE job_external_publication_changes SET ${column} = NULL`)),
    ).rejects.toThrow();
  }
  await expect(history()).rejects.toThrow();
  const otherRow = first(
    (await history({ job: second, posting: 2147483647, version: 2147483647 })).rows,
  );
  await history({ job: second });
  await history({ version: 2147483647 });
  await t.db.delete(jobs).where(eq(jobs.id, job));
  const remaining = (
    await t.db.execute(sql`SELECT * FROM job_external_publication_changes ORDER BY version`)
  ).rows;
  expect(remaining).toHaveLength(2);
  expect(remaining[1]).toEqual(otherRow);
  await t.db.delete(organizations).where(eq(organizations.id, org));
  expect((await t.db.execute(sql`SELECT * FROM job_external_publication_changes`)).rows).toEqual(
    [],
  );
});
it("keeps strict minimal attribution and previous staff facts across later changes", async () => {
  const credential = randomUUID();
  for (const patch of [
    { kind: "unknown" },
    { subject: "malformed" },
    { credential: "malformed" },
    { credential },
    { client: "client" },
    { kind: "api" },
    { kind: "api", credential, client: "client" },
    { kind: "oauth" },
    { kind: "oauth", credential },
    { kind: "oauth", client: "client" },
    { kind: "oauth", credential, client: "" },
    { kind: "oauth", credential, client: "x".repeat(2049) },
  ]) {
    await expect(history(patch)).rejects.toThrow();
  }
  const firstRow = first((await history()).rows);
  await history({ version: 2, kind: "api", credential, operation: "withdraw" });
  for (const [version, client] of [
    [3, "c"],
    [4, "x".repeat(2048)],
  ] as const) {
    await history({ version, kind: "oauth", credential, client });
  }
  const rows = (
    await t.db.execute(sql`SELECT * FROM job_external_publication_changes ORDER BY version`)
  ).rows;
  expect(rows[0]).toEqual(firstRow);
  expect(first(rows.slice(1)).subject_token).not.toBe(firstRow.subject_token);
  expect(rows.map((row) => row.actor_kind)).toEqual(["ui", "api", "oauth", "oauth"]);
  expect(Object.keys(firstRow).sort()).toEqual(
    [
      "id",
      "job_id",
      "organization_id",
      "version",
      "posting_version",
      "policy_version",
      "operation",
      "changed_at",
      "subject_token",
      "actor_kind",
      "credential_id",
      "client_id",
    ].sort(),
  );
});
