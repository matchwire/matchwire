import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps the exclusion with its company name and original identifier",
  169,
  `INSERT INTO candidate_refusals(person_id,refused_org_id,company_name)
 SELECT p.id,o.id,o.name FROM persons p CROSS JOIN organizations o;`,
  ["candidate_refusals"],
  async (t) => {
    expect(
      (await t.pool.query("SELECT to_regclass('intent_visibility_exclusions') AS legacy")).rows,
    ).toEqual([{ legacy: null }]);
  },
);
