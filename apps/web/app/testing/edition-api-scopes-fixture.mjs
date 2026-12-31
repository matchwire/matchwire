// Boot-test fixture: a minimal EE-shaped module (no dependency on
// @matchwire/ee) that adds API scopes through the seam's public slot — the
// loader really dynamic-imports this file's URL. The scopes cover what an
// entry can say about consent: both sides, the employer side alone, and
// neither (a scope only an API key can hold). Plain .mjs for the reason
// edition-register-fixture.mjs states.
import { apiScopeBundleSlot, editionMetadataSlot } from "@matchwire/edition";
import { oneApiScope } from "@matchwire/edition/testing";
import { SUPPORTED_LOCALES } from "@matchwire/schema";

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/web-api-scopes-fixture",
    version: "1.2.3",
  });
  const both = oneApiScope(SUPPORTED_LOCALES);
  registry.register(apiScopeBundleSlot, [
    both,
    {
      scope: "test_ee_staff:write",
      consent: {
        employer: Object.fromEntries(
          SUPPORTED_LOCALES.map((locale) => [locale, `test-ee staff scope, employer (${locale})`]),
        ),
      },
    },
    { scope: "test_ee_key:write", consent: {} },
  ]);
}
