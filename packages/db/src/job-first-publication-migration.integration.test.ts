import { expect, it, onTestFinished } from "vitest";
import { createTestDb } from "./testing/harness";
import { repeatUpgrade } from "./testing/initial-schema";
it("leaves existing jobs and organizations unknown and records every later one", async () => {
  const db = await createTestDb();
  onTestFinished(() => db.drop());
  const { pool } = db;
  // Every write names only the columns that the previous release knows.
  const addOrganization = async (name: string): Promise<string> =>
    (await pool.query("INSERT INTO organizations(name) VALUES ($1) RETURNING id", [name])).rows[0]
      .id;
  const addJob = async (organizationId: string, live: boolean): Promise<string> =>
    (
      await pool.query(
        `INSERT INTO jobs(organization_id,title,posting,published_at)
           VALUES ($1,'job','{}',CASE WHEN $2::boolean THEN now() END) RETURNING id`,
        [organizationId, live],
      )
    ).rows[0].id;
  const publish = (id: string) =>
    pool.query("UPDATE jobs SET published_at = now(), updated_at = now() WHERE id = $1", [id]);
  const jobRecord = async (id: string) =>
    (
      await pool.query(
        `SELECT publication_history_known AS known, first_published_at IS NOT NULL AS dated,
                  first_published_at IS NOT DISTINCT FROM published_at AS current
           FROM jobs WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const organizationRecord = async (id: string) =>
    (
      await pool.query(
        `SELECT publication_history_known AS known, first_publication_at IS NOT NULL AS dated,
                  first_publication_job_id AS job
           FROM organizations WHERE id = $1`,
        [id],
      )
    ).rows[0];

  const oldOrganization = await addOrganization("before the record");
  const oldLive = await addJob(oldOrganization, true);
  const oldDraft = await addJob(oldOrganization, false);
  await pool.query("UPDATE jobs SET publication_history_known=false,first_published_at=NULL");
  await pool.query(
    "UPDATE organizations SET publication_history_known=false,first_publication_at=NULL,first_publication_job_id=NULL",
  );
  await repeatUpgrade(db);

  await publish(oldDraft);
  for (const id of [oldLive, oldDraft]) {
    expect(await jobRecord(id)).toMatchObject({ known: false, dated: false });
  }
  const newJob = await addJob(oldOrganization, false);
  await publish(newJob);
  expect(await jobRecord(newJob)).toEqual({ known: true, dated: true, current: true });
  expect(await organizationRecord(oldOrganization)).toEqual({
    known: false,
    dated: false,
    job: null,
  });

  const newOrganization = await addOrganization("after the record");
  const inserted = await addJob(newOrganization, true);
  expect(await jobRecord(inserted)).toEqual({ known: true, dated: true, current: true });
  expect(await organizationRecord(newOrganization)).toEqual({
    known: true,
    dated: true,
    job: inserted,
  });

  // A guessed date on a row older than the record is refused.
  await expect(
    pool.query("UPDATE jobs SET first_published_at = now() WHERE id = $1", [oldLive]),
  ).rejects.toThrow("jobs_first_published_known_check");
  await expect(
    pool.query(
      "UPDATE organizations SET first_publication_at = now(), first_publication_job_id = $2 WHERE id = $1",
      [oldOrganization, oldLive],
    ),
  ).rejects.toThrow("organizations_first_publication_known_check");
});
