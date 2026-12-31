import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "preserves the two distinct lanes and their empty defaults",
  152,
  `INSERT INTO job_evaluation_forms(job_id,organization_id) SELECT id,organization_id FROM jobs;`,
  ["job_evaluation_forms"],
  async (t) => {
    expect((await t.pool.query("SELECT aspects FROM job_evaluation_forms")).rows).toEqual([
      { aspects: { doc: [], interview: [] } },
    ]);
  },
);
