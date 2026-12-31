import { isConnectorConfigured } from "@matchwire/connectors";
import { importConnectorProviderSchema } from "@matchwire/schema";
import { data } from "react-router";
import { startConnectorConnect } from "../connector-connections.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/org-settings-connector-start";

/**
 * The staff connections tab's connector kick-off: a document-POST
 * resource route — the provider answers with an external 303, which is a
 * document navigation, never a fetcher's to follow (the candidate calendar
 * start's shape). The provider rides the form body; a full staff session is
 * the gate (sources are org assets managed from the personal settings
 * modal's connections tab, ADR-0148 revision), and an unconfigured provider
 * refuses instead of 303ing nowhere. The OAuth round-trip completes on the
 * unchanged callback path `/org/connections/:provider/callback` (registered
 * redirect URIs must survive the page's retirement).
 */
export async function action({ request, context }: Route.ActionArgs) {
  await requireFullStaff(request, context);
  const form = await request.formData();
  const provider = importConnectorProviderSchema.safeParse(form.get("provider"));
  if (!provider.success || !isConnectorConfigured(provider.data)) {
    throw data(null, { status: 400 });
  }
  return startConnectorConnect(request, provider.data);
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
