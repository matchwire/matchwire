import { strict as assert } from "node:assert";
import { test } from "node:test";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { E2E_AUTH_SECRETS, signedConsentQuery } from "./oauth-consent-query.ts";

// Check the seed with the plugin's verifier. A different canonical form, signature encoding
// or expiry unit would redirect both consent screenshots to the home page.

const INPUT = {
  clientId: "vrt-consent-client",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  scopes: ["profile:read", "search:read", "offline_access"],
};

test("signedConsentQuery verifies under verifyOAuthQueryParams for each realm's pinned secret", async () => {
  for (const realm of ["candidate", "staff"] as const) {
    const query = signedConsentQuery(realm, INPUT);
    assert.equal(await verifyOAuthQueryParams(query, E2E_AUTH_SECRETS[realm]), true);
    const other = realm === "candidate" ? "staff" : "candidate";
    assert.equal(await verifyOAuthQueryParams(query, E2E_AUTH_SECRETS[other]), false);
    const params = new URLSearchParams(query);
    assert.equal(params.get("client_id"), INPUT.clientId);
    assert.equal(params.get("scope"), INPUT.scopes.join(" "));
    assert.equal(params.get("redirect_uri"), INPUT.redirectUri);
  }
});

test("a tampered or expired query fails the plugin's verifier", async () => {
  const tampered = new URLSearchParams(signedConsentQuery("candidate", INPUT));
  tampered.set("scope", "profile:read profile:write");
  assert.equal(
    await verifyOAuthQueryParams(tampered.toString(), E2E_AUTH_SECRETS.candidate),
    false,
  );
  const expired = signedConsentQuery("candidate", { ...INPUT, validForSeconds: -1 });
  assert.equal(await verifyOAuthQueryParams(expired, E2E_AUTH_SECRETS.candidate), false);
});
