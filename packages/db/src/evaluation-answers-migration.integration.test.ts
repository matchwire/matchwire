import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps the typed answers and stage attached to the candidacy",
  153,
  `INSERT INTO requisitions(organization_id,job_id) SELECT organization_id,id FROM jobs;
 INSERT INTO candidacies(organization_id,requisition_id,person_id,state,applied_at,state_changed_at)
 SELECT r.organization_id,r.id,p.id,'applied',now(),now() FROM requisitions r CROSS JOIN persons p;
 INSERT INTO candidacy_decision_records(organization_id,candidacy_id,job_id,person_id,stage,aspect_answers)
 SELECT c.organization_id,c.id,r.job_id,c.person_id,'doc','[{"answer":true}]' FROM candidacies c JOIN requisitions r ON r.id=c.requisition_id;`,
  ["candidacy_decision_records"],
  async (t) => {
    await expectViolation(t.pool.query("UPDATE candidacy_decision_records SET stage='other'"), {
      constraint: "candidacy_decision_records_stage_check",
    });
  },
);
