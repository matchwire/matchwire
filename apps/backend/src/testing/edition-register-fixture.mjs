// Boot-test fixture for edition-boot.test.ts: a minimal EE-shaped module
// (no dependency on @matchwire/ee) registering edition metadata through the
// seam's public slot — the loader really dynamic-imports this file's URL.
// Plain .mjs on purpose (deliberate carve-out from AGENTS' no-new-plain-JS
// rule): it must survive a real dynamic import() of a file:// URL.
import { editionMetadataSlot } from "@matchwire/edition";

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/backend-boot-fixture",
    version: "1.2.3",
  });
}
