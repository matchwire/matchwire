// Boot-test fixture for edition.server.test.ts: an EE-shaped module whose
// register(registry, host) reports once through each of the host's two report
// methods, so the test can read where the boot site connected them. Plain .mjs
// for the same reason as edition-register-fixture.mjs: the loader really
// dynamic-imports this file's URL.
import { editionMetadataSlot } from "@matchwire/edition";

export function register(registry, host) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/web-host-fixture",
    version: "1.2.3",
  });
  host.captureException(new Error("web host fixture: reported exception"), {
    tags: { source: "web-host-fixture" },
    contexts: { run: { count: 1 } },
  });
  host.captureMessage("web host fixture: reported message", {
    level: "error",
    tags: { source: "web-host-fixture" },
  });
}
