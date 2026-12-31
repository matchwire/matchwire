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
import { defaultChannels } from "@matchwire/db";
import { installApiScopes, installNotificationKinds } from "@matchwire/schema";
import * as Sentry from "@sentry/node";

/**
 * Edition boot for the agent-core server (ADR-0037, ADR-0131): resolve which
 * edition this process runs — community, or the EE module named by
 * `MW_EE_MODULE` — BEFORE the HTTP listener accepts its first request. The
 * `/mcp` route's `createMcpServer` reads the edition per request and
 * hard-errors on an undecided state, so calling this before `listen` is what
 * makes that read safe. Fail-fast is inherited from `loadEdition()`: a
 * configured-but-broken EE module aborts the boot (a deployment mistake,
 * never a silent community fallback); unset env boots community without
 * attempting any import. One log line through the shared formatter makes the
 * running instance's edition readable from any boot log — the same line
 * apps/web prints.
 *
 * The notification kinds and the API scopes the module adds are taken in
 * here, right after the load and before anything else runs: each vocabulary
 * is fixed from its first read on, so this is the one moment they can be
 * added. A bundle its vocabulary refuses aborts the boot like a broken
 * module; community, or a module that adds none, installs the empty bundles
 * and has the core kinds and the core scopes. The notification channels the
 * module adds are read once after the installs, for the same reason: every
 * fire point reads the composed list on each publish, and a bundle it refuses
 * would otherwise surface at the first publish instead of at boot.
 *
 * The server and the worker both boot through here, and both initialized
 * Sentry in instrument.mjs before this module was evaluated, so the host
 * services an EE module receives report there. Inert without SENTRY_DSN, like
 * every other capture in this app.
 */
export async function bootEdition(): Promise<void> {
  await loadEdition({ host: createHostServices(Sentry) });
  installNotificationKinds(getExtensionBundle(notificationKindBundleSlot));
  installApiScopes(getExtensionBundle(apiScopeBundleSlot));
  defaultChannels();
  console.info(
    formatEditionBootLog(
      getEdition(),
      hasExtension(editionMetadataSlot) ? getExtension(editionMetadataSlot) : undefined,
    ),
  );
}
