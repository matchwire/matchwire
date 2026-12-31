// Boot-test fixture for edition-boot.test.ts: an EE-shaped module whose API
// scope bundle the vocabulary refuses — its second entry takes the name of a
// core scope. Plain .mjs for the reason edition-register-fixture.mjs states.
import { apiScopeBundleSlot, editionMetadataSlot } from "@matchwire/edition";
import { oneApiScope } from "@matchwire/edition/testing";
import { SUPPORTED_LOCALES } from "@matchwire/schema";

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/backend-api-scopes-refused-fixture",
    version: "1.2.3",
  });
  registry.register(apiScopeBundleSlot, [
    oneApiScope(SUPPORTED_LOCALES),
    { ...oneApiScope(SUPPORTED_LOCALES), scope: "posting:write" },
  ]);
}
