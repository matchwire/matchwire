// Boot-test fixture: a minimal EE-shaped module (no dependency on
// @matchwire/ee) that adds one notification kind through the seam's public
// slot — the loader really dynamic-imports this file's URL. Plain .mjs for
// the reason edition-register-fixture.mjs states.
import { editionMetadataSlot, notificationKindBundleSlot } from "@matchwire/edition";
import { oneNotificationKind } from "@matchwire/edition/testing";
import { SUPPORTED_LOCALES } from "@matchwire/schema";

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/backend-notification-kinds-fixture",
    version: "1.2.3",
  });
  registry.register(notificationKindBundleSlot, [oneNotificationKind(SUPPORTED_LOCALES)]);
}
