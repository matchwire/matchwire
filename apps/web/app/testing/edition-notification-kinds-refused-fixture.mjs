// Boot-test fixture for edition.server.test.ts: an EE-shaped module whose
// notification kind bundle the vocabulary refuses — its second entry takes
// the name of a core kind. Plain .mjs for the reason
// edition-register-fixture.mjs states.
import { editionMetadataSlot, notificationKindBundleSlot } from "@matchwire/edition";
import { oneNotificationKind } from "@matchwire/edition/testing";
import { SUPPORTED_LOCALES } from "@matchwire/schema";

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/web-notification-kinds-refused-fixture",
    version: "1.2.3",
  });
  registry.register(notificationKindBundleSlot, [
    oneNotificationKind(SUPPORTED_LOCALES),
    { ...oneNotificationKind(SUPPORTED_LOCALES), kind: "job_published" },
  ]);
}
