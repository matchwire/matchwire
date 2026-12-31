import { randomUUID } from "node:crypto";
import {
  CANDIDATE_PROFILE_VERSION,
  grantJobExternalPublicationInputSchema,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  getJobExternalPublication as read,
  permissionStatusSql,
} from "./job-external-publication-read";
import { jobs, jobStaffAssignments, organizations, orgMemberships, persons } from "./schema";
import { createTestDb, first, truncateAll, type TestDb } from "./testing/harness";
import type { Transaction } from "./transaction";

let t: TestDb;
let org: string;
let other: string;
let job: string;
let confidential: string;
let foreign: string;
let owner: string;
let interviewer: string;
let member: string;
let admin: string;
const keys = [
  "jobId",
  "organizationId",
  "mode",
  "version",
  "policyVersion",
  "originalPublishedAt",
  "firstPublishedAt",
  "contentUpdatedAt",
  "validThrough",
  "stopReason",
  "permissionStatus",
  "evaluatedAt",
].sort();
const instant = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
const dates = [
  "originalPublishedAt",
  "firstPublishedAt",
  "contentUpdatedAt",
  "validThrough",
] as const;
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
  ).map((r) => r.id) as [string, string];
  [job, confidential, foreign] = (
    await t.db.execute<{ id: string }>(sql`INSERT INTO jobs
    (organization_id,title,posting,assignee_only,published_at) VALUES
    (${org},'ordinary','{"privateBody":"body-sentinel"}',false,statement_timestamp()),
    (${org},'confidential','{}',true,NULL),(${other},'foreign','{}',false,NULL) RETURNING id`)
  ).rows.map((r) => r.id) as [string, string, string];
  [owner, interviewer, member, admin] = (
    await t.db
      .insert(persons)
      .values(
        ["owner", "interviewer", "member", "admin"].map((name) => ({
          name,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
        })),
      )
      .returning()
  ).map((r) => r.id) as [string, string, string, string];
  await t.db.insert(orgMemberships).values(
    [owner, interviewer, member, admin].map((personId) => ({
      organizationId: org,
      personId,
      role: personId === admin ? ("admin" as const) : ("member" as const),
    })),
  );
  await t.db.insert(jobStaffAssignments).values([
    { organizationId: org, jobId: confidential, personId: owner, role: "owner" },
    { organizationId: org, jobId: confidential, personId: interviewer, role: "interviewer" },
  ]);
  await t.db.execute(
    sql`INSERT INTO job_versions (organization_id,job_id,version,posting) VALUES (${org},${job},1,'{}')`,
  );
  await t.db.execute(sql`INSERT INTO job_external_publication_changes
    (job_id,organization_id,version,posting_version,policy_version,operation,subject_token,actor_kind,credential_id,client_id)
    VALUES (${job},${org},1,1,1,'grant',${randomUUID()},'oauth',${randomUUID()},'client-sentinel')`);
  await t.db.execute(
    sql`SELECT graphile_worker.add_job('fixture:sentinel','{"private":"queue-sentinel"}')`,
  );
});

/** Every row of the watched tables, read on `db`: `t.other` from inside a transaction of `t.db`. */
async function snapshot(db = t.db) {
  const names = [
    "jobs",
    "job_versions",
    "job_external_publications",
    "job_external_publication_changes",
    "job_staff_assignments",
    "org_memberships",
    "impressions",
    "disclosure_events",
    "graphile_worker._private_jobs",
    "graphile_worker._private_tasks",
    "graphile_worker._private_job_queues",
  ];
  return Promise.all(
    names.map(
      async (name) =>
        (
          await db.execute(
            sql.raw(
              `SELECT row_to_json(r)::text AS row FROM ${name} r ORDER BY row_to_json(r)::text`,
            ),
          )
        ).rows,
    ),
  );
}
async function readOnly(run: (tx: Transaction) => Promise<void>, db = t.db) {
  const before = await snapshot(db);
  await db.transaction(run, { accessMode: "read only" });
  expect(await snapshot(db)).toEqual(before);
}
async function get(tx: Transaction, id = job, person: string | null = member) {
  const result = await read(tx, { organizationId: org }, { side: "staff", personId: person }, id);
  if (result) {
    expect(Object.keys(result).sort()).toEqual(keys);
    expect(result.evaluatedAt).toMatch(instant);
    for (const key of dates) if (result[key] !== null) expect(result[key]).toMatch(instant);
  }
  return result;
}
async function permit(id = job) {
  await t.db.execute(sql`INSERT INTO job_external_publications
    (job_id,organization_id,mode,policy_version,original_published_at,first_published_at,content_updated_at,valid_through)
    SELECT ${id},organization_id,'indexable',1,
      date_trunc('second',statement_timestamp()) - interval '2 days' + interval '123456 microseconds',
      date_trunc('second',statement_timestamp()) - interval '2 days' + interval '123457 microseconds',
      date_trunc('second',statement_timestamp()) - interval '2 days' + interval '123458 microseconds',
      date_trunc('second',statement_timestamp()) + interval '1 day' + interval '654321 microseconds'
    FROM jobs WHERE id=${id}`);
}
it("R1/R7: exact defaults and explicit rows preserve independent facts without market-date inference", async () => {
  const defaults = {
    jobId: job,
    organizationId: org,
    mode: "market-only",
    version: 0,
    policyVersion: null,
    originalPublishedAt: null,
    firstPublishedAt: null,
    contentUpdatedAt: null,
    validThrough: null,
    stopReason: null,
    permissionStatus: "not-permitted",
  };
  for (const explicit of [false, true]) {
    if (explicit)
      await t.db.execute(
        sql`INSERT INTO job_external_publications(job_id,organization_id) VALUES (${job},${org})`,
      );
    await t.db
      .update(jobs)
      .set({ updatedAt: new Date(1000), publishedAt: new Date(2000) })
      .where(eq(jobs.id, job));
    await readOnly(async (tx) => {
      const r = await get(tx);
      expect(r).toEqual({ ...defaults, evaluatedAt: r?.evaluatedAt });
    });
  }
  await t.db.execute(sql`DELETE FROM job_external_publications`);
  await permit();
  await readOnly(async (tx) => {
    const publication = (await get(tx))!;
    expect(publication).toEqual({
      ...defaults,
      mode: "indexable",
      policyVersion: 1,
      permissionStatus: "permitted",
      ...Object.fromEntries(dates.map((k) => [k, expect.stringMatching(instant)])),
      evaluatedAt: publication.evaluatedAt,
    });
    expect(new Set(dates.map((k) => publication[k])).size).toBe(4);
  });
  await t.db.execute(
    sql`UPDATE job_external_publications SET mode='market-only',version=7,stop_reason='withdrawn'`,
  );
  await readOnly(async (tx) => {
    const publication = (await get(tx))!;
    expect(publication).toEqual({
      ...defaults,
      version: 7,
      policyVersion: 1,
      stopReason: "withdrawn",
      ...Object.fromEntries(dates.map((k) => [k, expect.stringMatching(instant)])),
      evaluatedAt: publication.evaluatedAt,
    });
  });
});
it("R2/R7: the complete staff visibility and null matrix uses a read-only transaction", async () => {
  await permit(confidential);
  await permit(foreign);
  const matrix = async (allowed: (string | null)[]) =>
    readOnly(async (tx) => {
      for (const person of [owner, interviewer, member, admin, null]) {
        expect(await get(tx, job, person)).not.toBeNull();
        const r = await get(tx, confidential, person);
        if (allowed.includes(person)) expect(r).not.toBeNull();
        else expect(r).toBeNull();
      }
      for (const id of ["malformed", randomUUID(), foreign]) expect(await get(tx, id)).toBeNull();
    });
  await matrix([owner, interviewer]);
  await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, owner));
  await matrix([interviewer]);
  await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, interviewer));
  await matrix([admin]);
  await t.db
    .insert(jobStaffAssignments)
    .values({ organizationId: org, jobId: confidential, personId: member, role: "owner" });
  await matrix([member]);
});

function isNotPermitted(mode: string, reason: string | null) {
  return mode === "market-only" || reason === "withdrawn";
}

it("R4/R7: stored mode and withdrawal take precedence over expiry", async () => {
  await permit();
  for (const mode of ["market-only", "indexable"])
    for (const reason of [null, "withdrawn"])
      for (const future of [true, false]) {
        await t.db.execute(sql`UPDATE job_external_publications SET mode=${mode},stop_reason=${reason},
      valid_through=statement_timestamp()+${future ? "1 day" : "-1 day"}::interval`);
        await readOnly(async (tx) => {
          const r = (await get(tx))!;
          expect([r.mode, r.stopReason, r.permissionStatus]).toEqual([
            mode,
            reason,
            isNotPermitted(mode, reason) ? "not-permitted" : future ? "permitted" : "expired",
          ]);
        });
      }
});
it("R4: the production SQL compares equality and one microsecond on each side in one statement", async () => {
  await readOnly(async (tx) => {
    const result = await tx
      .select({
        equal: permissionStatusSql(sql`'indexable'`, sql`NULL`, sql`statement_timestamp()`),
        before: permissionStatusSql(
          sql`'indexable'`,
          sql`NULL`,
          sql`statement_timestamp()-interval '1 microsecond'`,
        ),
        after: permissionStatusSql(
          sql`'indexable'`,
          sql`NULL`,
          sql`statement_timestamp()+interval '1 microsecond'`,
        ),
      })
      .from(jobs)
      .where(eq(jobs.id, job));
    expect(result).toEqual([{ equal: "expired", before: "expired", after: "permitted" }]);
  });
});
it("R5/R7: all returned dates round-trip losslessly, including offset normalization and grant input", async () => {
  await permit();
  const input = first(
    (
      await t.db.execute<{ offset: string; utc: string }>(sql`SELECT
    to_char(original_published_at AT TIME ZONE 'Asia/Tokyo','YYYY-MM-DD"T"HH24:MI:SS.US')||'+09:00' AS offset,
    to_char(original_published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS utc
    FROM job_external_publications WHERE job_id=${job}`)
    ).rows,
  );
  await t.db.execute(
    sql`UPDATE job_external_publications SET original_published_at=${input.offset}::timestamptz WHERE job_id=${job}`,
  );
  await readOnly(async (tx) => {
    await tx.execute(sql`SET LOCAL TIME ZONE 'Asia/Tokyo'`);
    const publication = (await get(tx))!;
    expect(publication.originalPublishedAt).toBe(input.utc);
    const parsed = grantJobExternalPublicationInputSchema.parse({
      jobId: job,
      expectedPermissionVersion: publication.version,
      expectedPostingVersion: 1,
      policyVersion: publication.policyVersion,
      originalPublishedAt: publication.originalPublishedAt,
      validThrough: publication.validThrough,
    });
    const equal = first(
      (
        await tx.execute(sql`SELECT
      original_published_at=${parsed.originalPublishedAt}::timestamptz AS original,
      first_published_at=${publication.firstPublishedAt}::timestamptz AS first,
      content_updated_at=${publication.contentUpdatedAt}::timestamptz AS content,
      valid_through=${parsed.validThrough}::timestamptz AS expiry,
      ${publication.evaluatedAt}::timestamptz IS NOT NULL AS evaluated
      FROM job_external_publications WHERE job_id=${job}`)
      ).rows,
    );
    expect(equal).toEqual({
      original: true,
      first: true,
      content: true,
      expiry: true,
      evaluated: true,
    });
    expect(publication.originalPublishedAt?.slice(-7)).toBe("123456Z");
    expect(publication.firstPublishedAt?.slice(-7)).toBe("123457Z");
    expect(publication.contentUpdatedAt?.slice(-7)).toBe("123458Z");
    const offset = first(
      (
        await tx.execute<{ value: string }>(sql`SELECT to_char(
      original_published_at AT TIME ZONE 'Asia/Tokyo','YYYY-MM-DD"T"HH24:MI:SS.US')||'+09:00' AS value
      FROM job_external_publications WHERE job_id=${job}`)
      ).rows,
    ).value;
    expect(offset).not.toBe(publication.originalPublishedAt);
    expect(
      first(
        (
          await tx.execute(
            sql`SELECT ${offset}::timestamptz=${publication.originalPublishedAt}::timestamptz AS equal`,
          )
        ).rows,
      ),
    ).toEqual({ equal: true });
  });
});
it("R6: a long outer transaction expires using statement time, not transaction time", async () => {
  await permit();
  await t.db.transaction(
    async (tx) => {
      await tx.execute(sql`SELECT transaction_timestamp()`);
      // Commit the fixture deadline only after this read transaction has started.
      await t.other.execute(sql`UPDATE job_external_publications
      SET valid_through=clock_timestamp()+interval '1 millisecond' WHERE job_id=${job}`);
      const before = await snapshot(t.other);
      await tx.execute(sql`SELECT pg_sleep(greatest(0,extract(epoch FROM valid_through-clock_timestamp()))+0.001)
      FROM job_external_publications WHERE job_id=${job}`);
      const clocks = first(
        (
          await tx.execute(sql`SELECT transaction_timestamp()<valid_through AS older,
      statement_timestamp()>valid_through AS passed FROM job_external_publications WHERE job_id=${job}`)
        ).rows,
      );
      expect(clocks).toEqual({ older: true, passed: true });
      expect((await get(tx))?.permissionStatus).toBe("expired");
      expect(await snapshot(t.other)).toEqual(before);
    },
    { isolationLevel: "read committed", accessMode: "read only" },
  );
});
it("R6: committed fixture withdrawal is fresh on READ COMMITTED; REPEATABLE READ keeps older facts", async () => {
  await permit();
  const before = await snapshot();
  await t.db.transaction(
    async (tx) => {
      expect((await get(tx))?.permissionStatus).toBe("permitted");
      await t.other.transaction(async (writer) => {
        await writer.execute(
          sql`UPDATE job_external_publications SET version=1,stop_reason='withdrawn' WHERE job_id=${job}`,
        );
      });
      expect((await get(tx))?.permissionStatus).toBe("permitted");
      await readOnly(async (fresh) => {
        const r = (await get(fresh))!;
        expect([r.version, r.permissionStatus]).toEqual([1, "not-permitted"]);
      }, t.other);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  const after = await snapshot();
  expect(after.filter((_, i) => i !== 2)).toEqual(before.filter((_, i) => i !== 2));
});
