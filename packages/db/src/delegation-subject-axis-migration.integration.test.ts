import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps the coordinator and its append-only consumption without the old subject column",
  216,
  `INSERT INTO candidate_standing_delegations(person_id,verb) SELECT id,'slots' FROM persons;
 INSERT INTO delegation_consumptions(organization_id,provenance,delegation_id,person_token,job_id,tool_name,occurred_at)
 SELECT j.organization_id,'observed',d.id,p.subject_token,j.id,'respond_interview_slot',now() FROM jobs j CROSS JOIN persons p CROSS JOIN candidate_standing_delegations d;`,
  ["candidate_standing_delegations", "delegation_consumptions"],
  async (t) => {
    await expect(t.pool.query("DELETE FROM delegation_consumptions")).rejects.toThrow(
      /append-only/,
    );
    await expect(
      t.pool.query("SELECT subject_kind FROM candidate_standing_delegations"),
    ).rejects.toMatchObject({ code: "42703" });
  },
);
