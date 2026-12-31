import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "preserves owners, interviewers and unassigned jobs without guessing a publisher",
  270,
  `INSERT INTO job_staff_assignments(organization_id,job_id,person_id,role)
 SELECT j.organization_id,j.id,p.id,'owner' FROM jobs j CROSS JOIN persons p;
 INSERT INTO jobs(organization_id,title,posting) SELECT id,'unrecorded','{}' FROM organizations;
 INSERT INTO job_staff_assignments(organization_id,job_id,person_id,role)
 SELECT j.organization_id,j.id,p.id,'interviewer' FROM jobs j CROSS JOIN persons p WHERE title='unrecorded';`,
  ["jobs", "job_staff_assignments"],
  async (t) => {
    await expectViolation(t.pool.query("UPDATE job_staff_assignments SET role='other'"), {
      constraint: "job_staff_assignments_role_check",
    });
  },
);
