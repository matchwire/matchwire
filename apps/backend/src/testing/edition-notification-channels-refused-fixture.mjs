// Boot-test fixture: a module whose notification channel bundle `@matchwire/db`
// refuses — its entry takes the name of a core channel. Plain .mjs for the
// reason edition-register-fixture.mjs states.
import { editionMetadataSlot, notificationChannelBundleSlot } from "@matchwire/edition";
import { oneNotificationChannel } from "@matchwire/edition/testing";

export function register(registry) {
  registry.register(editionMetadataSlot, {
    name: "@matchwire/backend-notification-channels-refused-fixture",
    version: "1.2.3",
  });
  registry.register(notificationChannelBundleSlot, [oneNotificationChannel({ name: "email" })]);
}
