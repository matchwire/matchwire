import { completeConnectorCallback } from "../connector-connections.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/org-connections-callback";

/**
 * OAuth callback for outbound source connections (ADR-0148) — a
 * redirect-only, non-page route: it never renders, every outcome lands back
 * on the settings modal's connections tab (`/org?settings=connections`, PRG
 * hint) or a typed error status. The path stays under `/org/connections/…`
 * because provider consoles hold it as a registered redirect URI. The state
 * cookie's nonce AND a full staff session are both required, so a stolen
 * cookie alone can never swap the organization's connection; full staff —
 * not admin — matches the tab's operation gate (sources are org
 * assets managed by the whole team, ADR-0148 revision).
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  return completeConnectorCallback(
    { context: { organizationId: session.organizationId }, personId: session.personId },
    request,
    params.provider,
  );
}

export default function OrgConnectionsCallback() {
  return null;
}
