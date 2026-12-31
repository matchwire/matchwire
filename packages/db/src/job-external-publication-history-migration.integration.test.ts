import { expect, it, onTestFinished } from "vitest";
import { createTestDb } from "./testing/harness";
import { repeatUpgrade } from "./testing/initial-schema";
it("adds empty history without changing existing permissions, published/draft jobs or versions", async () => {
  const db = await createTestDb();
  onTestFinished(() => db.drop());
  const { pool } = db;
  const org = (
    await pool.query(
      "INSERT INTO organizations(name) VALUES ('before publication storage') RETURNING id",
    )
  ).rows[0].id;
  const seeded = (
    await pool.query(
      `INSERT INTO jobs(organization_id,title,posting,published_at,assignee_only)
      VALUES ($1,'published','{"schemaVersion":"1.0.0","title":"published","description":"kept"}',now(),true),
             ($1,'draft','{"schemaVersion":"1.0.0","title":"draft","description":"also kept"}',null,false)
      RETURNING *`,
      [org],
    )
  ).rows;
  await pool.query(`INSERT INTO job_versions(organization_id,job_id,version,posting)
      SELECT organization_id,id,1,posting FROM jobs`);
  await pool.query(
    `INSERT INTO job_external_publications(job_id,organization_id,version,policy_version,original_published_at,valid_through,stop_reason)
      VALUES ($1,$2,4,1,to_timestamp(1),to_timestamp(4),'withdrawn')`,
    [seeded[0].id, org],
  );
  const permissionsBefore = (
    await pool.query("SELECT * FROM job_external_publications ORDER BY job_id")
  ).rows;
  const jobsBefore = (await pool.query("SELECT * FROM jobs ORDER BY id")).rows;
  const versionsBefore = (await pool.query("SELECT * FROM job_versions ORDER BY id")).rows;
  await repeatUpgrade(db);
  expect((await pool.query("SELECT * FROM jobs ORDER BY id")).rows).toEqual(jobsBefore);
  expect((await pool.query("SELECT * FROM job_versions ORDER BY id")).rows).toEqual(versionsBefore);
  expect(
    (await pool.query("SELECT * FROM job_external_publications ORDER BY job_id")).rows,
  ).toEqual(permissionsBefore);
  await pool.query("INSERT INTO jobs(organization_id,title,posting) VALUES ($1,'after','{}')", [
    org,
  ]);
  expect((await pool.query("SELECT * FROM job_external_publication_changes")).rows).toEqual([]);
});
