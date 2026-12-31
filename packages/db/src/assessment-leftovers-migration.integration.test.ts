import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps the cleaned assessment, nested claims and digest without recreating the model column",
  293,
  `INSERT INTO candidate_job_assessments(organization_id,job_id,person_id,payload,input_digest,generated_at)
 SELECT j.organization_id,j.id,p.id,'{"extra":{"claims":"retained"}}',repeat('a',64),now() FROM jobs j CROSS JOIN persons p;`,
  ["candidate_job_assessments"],
  async (t) => {
    await expect(
      t.pool.query("SELECT model_id FROM candidate_job_assessments"),
    ).rejects.toMatchObject({ code: "42703" });
  },
);
