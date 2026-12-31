import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps both public registrations without recreating legacy secrets or token columns",
  261,
  `INSERT INTO candidate_auth_oauth_clients(client_id,redirect_uris,token_endpoint_auth_method,require_pkce)
 VALUES ('client',ARRAY['https://example.org/callback'],'none',true);
 INSERT INTO staff_auth_oauth_clients(client_id,redirect_uris,token_endpoint_auth_method,require_pkce)
 VALUES ('client',ARRAY['https://example.org/callback'],'none',true);`,
  ["candidate_auth_oauth_clients", "staff_auth_oauth_clients"],
  async (t) => {
    for (const realm of ["candidate", "staff"]) {
      await expect(
        t.pool.query(`SELECT access_token FROM ${realm}_auth_oauth_access_tokens`),
      ).rejects.toMatchObject({ code: "42703" });
      await expect(
        t.pool.query(`SELECT redirect_urls FROM ${realm}_auth_oauth_clients`),
      ).rejects.toMatchObject({ code: "42703" });
    }
  },
);
