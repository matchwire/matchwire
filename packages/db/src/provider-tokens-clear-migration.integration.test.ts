import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "preserves account links without restoring tokens in either realm",
  275,
  `INSERT INTO candidate_auth_users(name,email,person_id)
 SELECT name,'one@example.org',id FROM persons;INSERT INTO staff_auth_users(name,email,person_id,organization_id)
 SELECT p.name,'two@example.org',p.id,o.id FROM persons p CROSS JOIN organizations o;
 INSERT INTO candidate_auth_accounts(account_id,provider_id,user_id,scope)
 SELECT 'one','google',id,'profile' FROM candidate_auth_users;
 INSERT INTO staff_auth_accounts(account_id,provider_id,user_id,scope)
 SELECT 'two','google',id,'profile' FROM staff_auth_users;`,
  ["candidate_auth_accounts", "staff_auth_accounts"],
  async (t) => {
    for (const realm of ["candidate", "staff"])
      expect(
        (
          await t.pool.query(
            `SELECT access_token,refresh_token,id_token FROM ${realm}_auth_accounts`,
          )
        ).rows,
      ).toEqual([{ access_token: null, refresh_token: null, id_token: null }]);
  },
);
