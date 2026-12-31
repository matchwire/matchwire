import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps the highest grade and the full note and rejects the retired grade",
  59,
  `INSERT INTO candidate_evaluations(organization_id,person_id,grade,note)
 SELECT o.id,p.id,'S',repeat('a',2000) FROM organizations o CROSS JOIN persons p;`,
  ["candidate_evaluations"],
  async (t) => {
    await expectViolation(t.pool.query("UPDATE candidate_evaluations SET grade='C'"), {
      constraint: "candidate_evaluations_grade_check",
    });
  },
);
