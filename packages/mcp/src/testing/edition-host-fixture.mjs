// Boot-test fixture for stdio.test.ts: an EE-shaped module whose
// register(registry, host) calls all four host methods, so the test can read
// that none of them writes to standard output — the JSON-RPC wire on the
// stdio transport. Plain .mjs on purpose (deliberate carve-out from AGENTS'
// no-new-plain-JS rule): the loader really dynamic-imports this file's URL.
import { editionMetadataSlot } from "@matchwire/edition";

export function register(registry, host) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/stdio-host-fixture",
    version: "1.2.3",
  });
  host.captureException(new Error("stdio host fixture: reported exception"), {
    tags: { source: "stdio-host-fixture" },
  });
  host.captureMessage("stdio host fixture: reported message", { level: "info" });
  host.captureMessage("stdio host fixture: reported error message", { level: "error" });
  host.logger.warn("stdio host fixture: warned");
  host.logger.error("stdio host fixture: failed");
}
