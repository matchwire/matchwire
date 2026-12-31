import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "retains the match stage and rejects the retired application stage",
  210,
  `UPDATE jobs SET posting='{"materials":[{"stage":"match"}]}';
 INSERT INTO material_requests(organization_id,job_id,person_id,origin,kind,stage)
 SELECT j.organization_id,j.id,p.id,'declaration','resume','match' FROM jobs j CROSS JOIN persons p;`,
  ["jobs", "material_requests"],
  async (t) => {
    await expectViolation(t.pool.query("UPDATE material_requests SET stage='application'"), {
      constraint: "material_requests_stage_check",
    });
  },
);
