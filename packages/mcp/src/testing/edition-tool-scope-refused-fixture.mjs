// Boot-test fixture for stdio.test.ts: an EE-shaped module whose API scope
// bundle is accepted (it adds nothing) and whose tool bundle carries a tool
// that bills a scope the process does not have — `test_missing:read`, a
// category no core scope spells and one the module did not add. Plain .mjs
// for the reason edition-host-fixture.mjs states.
import { editionMetadataSlot, mcpToolBundleSlot } from "@matchwire/edition";
import { oneMcpTool } from "@matchwire/edition/testing";

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/stdio-tool-scope-refused-fixture",
    version: "1.2.3",
  });
  registry.register(mcpToolBundleSlot, [{ ...oneMcpTool(), scope: "test_missing" }]);
}
