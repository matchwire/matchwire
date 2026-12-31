import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps the surviving fit report and rejects the retired result",
  278,
  `INSERT INTO job_fit_reports(organization_id,job_id,person_id,payload,input_digest,model_id,generated_at)
 SELECT j.organization_id,j.id,p.id,'{"kept":true}','digest','model',now() FROM jobs j CROSS JOIN persons p;`,
  ["job_fit_reports"],
  async (t) => {
    await expectViolation(t.pool.query(`UPDATE job_fit_reports SET payload='{"dropped":[]}'`), {
      constraint: "job_fit_reports_payload_dropped_check",
    });
  },
);
