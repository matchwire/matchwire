import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps candidate verification disabled without switching off the staff factor",
  179,
  `INSERT INTO candidate_auth_users(name,email,person_id)
 SELECT name,'one@example.org',id FROM persons;INSERT INTO staff_auth_users(name,email,person_id,organization_id)
 SELECT p.name,'two@example.org',p.id,o.id FROM persons p CROSS JOIN organizations o;
 UPDATE staff_auth_users SET two_factor_enabled=true;
 INSERT INTO staff_auth_two_factors(secret,backup_codes,user_id) SELECT 'fixture','[]',id FROM staff_auth_users;`,
  ["candidate_auth_users", "staff_auth_users", "staff_auth_two_factors"],
  async (t) => {
    expect(
      (await t.pool.query("SELECT two_factor_enabled FROM candidate_auth_users")).rows,
    ).toEqual([{ two_factor_enabled: false }]);
  },
);
