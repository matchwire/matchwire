import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps the rules without restoring condition tags and rejects an automatic rule with no value",
  283,
  `INSERT INTO job_conditions(organization_id,job_id,text,"position",classification,enabled,rule)
 SELECT organization_id,id,'condition',1,'auto',true,'{"value":"keep"}' FROM jobs;
 INSERT INTO candidate_private_conditions(person_id,text,"position",classification,enabled)
 SELECT id,'condition',1,'subjective',true FROM persons;`,
  ["job_conditions", "candidate_private_conditions"],
  async (t) => {
    await expectViolation(t.pool.query("UPDATE job_conditions SET rule=NULL"), {
      constraint: "job_conditions_rule_auto_check",
    });
  },
);
