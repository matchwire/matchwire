import { expect } from "vitest";
import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps market-only permission and refuses indexing without a date or policy",
  199,
  `INSERT INTO job_external_publications(job_id,organization_id) SELECT id,organization_id FROM jobs;`,
  ["job_external_publications", "jobs"],
  async (t) => {
    expect((await t.pool.query("SELECT mode,version FROM job_external_publications")).rows).toEqual(
      [{ mode: "market-only", version: 0 }],
    );
    await expectViolation(t.pool.query("UPDATE job_external_publications SET mode='indexable'"), {
      constraint: "job_external_publications_indexable_check",
    });
  },
);
