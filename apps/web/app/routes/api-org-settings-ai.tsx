import {
  getDb,
  listOAuthConnectionsForOrganization,
  revokeOAuthConnectionForOrgMember,
} from "@matchwire/db";
import { data } from "react-router";
import { staffMembershipSeat } from "../auth/staff-consent-seat.server";
import type { StaffAiSettingsData } from "../components/settings/staff-ai-settings";
import { connectionView, connectionGuide } from "../connections.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { requireStaffSession } from "../staff-session.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/api-org-settings-ai";

/**
 * The STAFF settings modal's AI-agent tab wire: the Lane A
 * self-service home (ADR-0175 R4 — "revocation is the person's own
 * settings"). The loader hands the EMPLOYER MCP entrance URL (`/mcp/org` —
 * the candidate `/mcp` would 401 every connection made here), the org docs
 * manual for every client tab, and the viewer's OWN OAuth connections only
 * (`listOAuthConnectionsForOrganization`'s personId filter) — an admin's
 * whole-org view retired with the org page: no organization-wide management
 * surface exists on this lane. The one write is the self-scoped
 * `revoke-oauth`: the person always comes from the session, so somebody
 * else's connection is structurally unreachable. No default export: this is
 * wire, never a rendered page.
 */

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const rows = await listOAuthConnectionsForOrganization(
    getDb(),
    { organizationId: session.organizationId },
    { personId: session.personId },
  );
  const seat = await staffMembershipSeat(session);
  return {
    ...connectionGuide(request, getLocale(context), "employer"),
    oauthConnections: rows.map((row) =>
      connectionView(row, "employer", seat, getLocale(context), (key) =>
        getInstance(context).t(`auth:${key}`),
      ),
    ),
  } satisfies StaffAiSettingsData;
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  if (form.get("_action") === "revoke-oauth") {
    const clientId = form.get("clientId");
    // client_id is the plugin's opaque DCR handle, not a UUID — shape-check only.
    const isMalformedClientId =
      typeof clientId !== "string" || clientId === "" || clientId.length > 255;
    if (isMalformedClientId) {
      return data({ error: t("connections:invalidSubmission") }, { status: 400 });
    }
    // Self-scoped and idempotent: the person is ALWAYS the session's own, so
    // a forged personId field is simply never read; someone else's client or
    // a gone one is a silent no-op.
    await revokeOAuthConnectionForOrgMember(
      getDb(),
      { organizationId: session.organizationId },
      { personId: session.personId, clientId },
    );
    return { ok: true as const };
  }
  return data({ error: t("connections:invalidSubmission") }, { status: 400 });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
