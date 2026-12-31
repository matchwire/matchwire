// Fixture for server-stop.integration.test.ts: an EE-shaped module that
// answers the Bearer key slot for the real server process, so an MCP client
// can connect to it with no credential row in the database. One key passes;
// one is refused only after a while, so a request that presents it is still
// in flight when a signal sent right after it arrives. Plain .mjs for the
// reason edition-register-fixture.mjs states.
import { bearerKeyExtensionSlot, editionMetadataSlot } from "@matchwire/edition";

const KEY = "server-stop-fixture-key";
const SLOWLY_REFUSED_KEY = "server-stop-fixture-slowly-refused-key";
const SLOWLY_REFUSED_MS = 400;

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/backend-one-key-fixture",
    version: "1.2.3",
  });
  registry.register(bearerKeyExtensionSlot, {
    resolve: async ({ secret }) => {
      if (secret === SLOWLY_REFUSED_KEY) {
        await new Promise((resolve) => setTimeout(resolve, SLOWLY_REFUSED_MS));
      }
      if (secret !== KEY) return null;
      return {
        organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        subjectToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        scopes: [],
        personId: null,
        credentialId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      };
    },
    confirmPublicationAuthority: async () => null,
  });
}
