import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps only the intended organization on a linked staff sign-in",
  287,
  `INSERT INTO staff_auth_users(name,email,person_id,organization_id)
 SELECT p.name,'two@example.org',p.id,o.id FROM persons p CROSS JOIN organizations o;
 INSERT INTO staff_auth_sso_providers(issuer,domain,user_id,provider_id,organization_id)
 SELECT 'https://example.org','example.org',id,'fixture',organization_id FROM staff_auth_users;
 INSERT INTO staff_auth_sessions(expires_at,token,user_id,sso_provider_id)
 SELECT now()+interval '1 hour','fixture',user_id,provider_id FROM staff_auth_sso_providers;`,
  ["staff_auth_users", "staff_auth_sso_providers", "staff_auth_sessions"],
  async (t) => {
    expect(
      (
        await t.pool.query(
          "SELECT count(*)::int AS n FROM staff_auth_users u JOIN staff_auth_sso_providers p ON p.user_id=u.id WHERE u.organization_id<>p.organization_id",
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
  },
);
