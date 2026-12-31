// Use `webhook` because the core registers no channel under that name. Keep this boot
// fixture loadable by Node like edition-register-fixture.mjs.
import { editionMetadataSlot, notificationChannelBundleSlot } from "@matchwire/edition";
import { oneNotificationChannel } from "@matchwire/edition/testing";

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/backend-notification-channels-fixture",
    version: "1.2.3",
  });
  registry.register(notificationChannelBundleSlot, [oneNotificationChannel({ name: "webhook" })]);
}
