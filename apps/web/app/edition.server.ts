/**
 * Edition boot (ADR-0037): resolve which edition this server runs —
 * community, or the EE module named by `MW_EE_MODULE` — BEFORE the first
 * request. Wired like db.server.ts: entry.server.tsx side-effect-imports this
 * module, and the SSR build target (es2022, vite.config.ts) allows the
 * top-level await. The canonical registry instance is this bundled copy; the
 * `--import` preload path would share state anyway via the seam's globalThis
 * symbol backing.
 *
 * Fail-fast is inherited from loadEdition(): a configured-but-broken EE module
 * aborts the boot (deployment mistake, never a silent community fallback);
 * unset env boots community without attempting any import. The single log line
 * makes the running instance's edition readable from any boot log.
 *
 * A build made with `MW_EE_WEB_MODULE` carries an EE module's routes, and those
 * routes read what the EE module registers at boot. Such a build started as
 * community would answer every one of them wrongly, so it does not start: the
 * build states the fact itself (edition-web-build.server.ts), and the check
 * below reads it. The reverse — an EE module on a build without the fact —
 * boots: it is every deployment whose EE module adds no web route.
 *
 * The notification kinds and the API scopes the module adds are taken in
 * right after the load: each vocabulary is fixed from its first read on, so
 * this is the one moment they can be added, and a bundle its vocabulary
 * refuses aborts the boot. The two authorization servers are configured on
 * their first request, after this, with the scopes they read then.
 *
 * Sentry was initialized by instrument.server.mjs before this module was
 * evaluated, so the host services an EE module receives report there. Inert
 * without SENTRY_DSN, like every other server-side capture in this app.
 */
import {
  apiScopeBundleSlot,
  createHostServices,
  editionMetadataSlot,
  formatEditionBootLog,
  getEdition,
  getExtension,
  getExtensionBundle,
  hasExtension,
  loadEdition,
  notificationKindBundleSlot,
} from "@matchwire/edition";
import { installApiScopes, installNotificationKinds } from "@matchwire/schema";
import * as Sentry from "@sentry/react-router";
import { editionWebBuild } from "./edition-web-build.server";

await loadEdition({ host: createHostServices(Sentry) });
installNotificationKinds(getExtensionBundle(notificationKindBundleSlot));
installApiScopes(getExtensionBundle(apiScopeBundleSlot));
if (editionWebBuild() !== null && getEdition() === "community") {
  throw new Error(
    "This build was made with MW_EE_WEB_MODULE set, so its route table expects an EE module, " +
      "but the server is starting without one. Set MW_EE_MODULE to the EE module, or deploy a " +
      "build made without MW_EE_WEB_MODULE — a build and a boot of different editions never " +
      "start. See docs/decisions/0037.",
  );
}
console.info(
  formatEditionBootLog(
    getEdition(),
    hasExtension(editionMetadataSlot) ? getExtension(editionMetadataSlot) : undefined,
  ),
);
