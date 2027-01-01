import { settingsAiKeysPoint } from "@matchwire/edition";
import { deriveOpenToWork, UUID_PATTERN } from "@matchwire/schema";
import { data } from "react-router";
import type { AiSettingsData } from "../components/settings/ai-settings";
import {
  connectionView,
  connectionGuide,
  deleteDeliveryEndpoint,
  loadDeliveryEndpoints,
  loadOAuthConnections,
  revokeOAuthConnection,
} from "../connections.server";
import { loadDelegationLedger, saveDelegationForPerson } from "../delegations.server";
import { loadWebFragment } from "../edition-web-fragment.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { loadProfile } from "../profile.server";
import { loadReplyAssistConsent, saveReplyAssistForPerson } from "../reply-assist.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/api-settings-ai";

/**
 * The CANDIDATE settings modal's AI-agent tab wire (ledger): the connect guide's derived MCP
 * URL (or its honest null — never
 * a synthesized URL), the per-product manual URLs, the person's OAuth
 * connections (the API keys the EE module issues are the module's fragment
 * at `settings-ai.keys`, loaded here and revoked through the module's own
 * route), every delivery endpoint the person has with the app that
 * registered it — and the delegation LEDGER: the one thing left to matchwire (answering
 * proposed interview slots inside the registered availability) as an on/off
 * state and the dormancy flag derived from the saved intent. The ledger's
 * reader is the candidate AI coordinator tab (`settings-modal.tsx`); the AI tab this wire is
 * named for does not render it. The
 * writes are the self-scoped OAuth revocation, which also deletes the
 * delivery endpoints that the app registered and answers their count, the
 * deletion of one delivery endpoint (`delete-endpoint`, the act the person's
 * AI has as a tool), the `save-delegation` on/off toggle, and the
 * `save-reply-assist` toggle of the person's consent to reply assistance,
 * whose state rides here for the same coordinator tab (ADR-0281);
 * the personId always
 * comes from the session, so somebody else's connection is structurally
 * unreachable. Scopes and plaintext secrets never reach the DOM. The staff
 * twin is `api-org-settings-ai.tsx`. No default export: this is wire, never
 * a rendered page.
 */

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const locale = getLocale(context);
  const [oauthRows, deliveryEndpoints, profile] = await Promise.all([
    loadOAuthConnections(session.personId),
    loadDeliveryEndpoints(session.personId),
    loadProfile(session.personId),
  ]);
  const oauthConnections: AiSettingsData["oauthConnections"] = oauthRows.map((row) =>
    connectionView(row, "candidate", "candidate", locale, (key) =>
      getInstance(context).t(`auth:${key}`),
    ),
  );
  const [ledger, replyAssist] = await Promise.all([
    loadDelegationLedger(session.personId),
    loadReplyAssistConsent(session.personId),
  ]);
  return {
    // What a module's fragment at the key table's place has for this person, under the point's id;
    // nothing when there is no fragment.
    ...(await loadWebFragment(settingsAiKeysPoint, { personId: session.personId })),
    oauthConnections,
    deliveryEndpoints,
    ledger: {
      // Dormancy is the coordinator's own interlock read (ADR-0165): the
      // toggle stays visible and editable — the sentence says the grant sleeps.
      dormant: !deriveOpenToWork(profile?.resume.mobility),
      enabled: ledger.enabled,
    },
    replyAssist: { enabled: replyAssist },
    ...connectionGuide(request, locale, "candidate"),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  const intent = form.get("_action");
  if (intent === "revoke-oauth") {
    const clientId = form.get("clientId");
    // client_id is the plugin's opaque handle, not a UUID — shape-check only.
    const isMalformedClientId =
      typeof clientId !== "string" || clientId === "" || clientId.length > 255;
    if (isMalformedClientId) {
      return data({ error: t("connections:invalidSubmission") }, { status: 400 });
    }
    // Person-scoped and idempotent: someone else's client or a gone one is a
    // silent no-op; personId always comes from the session.
    const { endpointsDeleted } = await revokeOAuthConnection(session.personId, clientId);
    return { ok: true as const, endpointsDeleted };
  }
  if (intent === "delete-endpoint") {
    const endpointId = form.get("endpointId");
    if (typeof endpointId !== "string" || !UUID_PATTERN.test(endpointId)) {
      return data({ error: t("connections:invalidSubmission") }, { status: 400 });
    }
    // Person-scoped and idempotent: an endpoint that is gone or belongs to
    // someone else is a silent no-op; personId always comes from the session.
    await deleteDeliveryEndpoint(session.personId, endpointId);
    return { ok: true as const };
  }
  if (intent === "save-delegation") {
    // Delegation grant and revoke are human-UI-only (ADR-0109). Identity
    // always comes from the session; the on/off value is untrusted boundary
    // input and anything but the two literals is refused before the choke.
    const enabled = form.get("enabled");
    if (enabled !== "1" && enabled !== "0") {
      return data({ error: t("connections:invalidSubmission") }, { status: 400 });
    }
    await saveDelegationForPerson({ personId: session.personId, enabled: enabled === "1" });
    return { ok: true as const, saved: "delegation" as const };
  }
  if (intent === "save-reply-assist") {
    // Consenting to reply assistance and stopping it are the person's acts on
    // this screen, where the notice is (ADR-0281). Turning it on must name
    // the notice the person read; a version other than the one in force
    // records nothing and asks them to read the screen again.
    const enabled = form.get("enabled");
    if (enabled !== "1" && enabled !== "0") {
      return data({ error: t("connections:invalidSubmission") }, { status: 400 });
    }
    if (enabled === "0") {
      await saveReplyAssistForPerson({ personId: session.personId, enabled: false });
      return { ok: true as const, saved: "reply-assist" as const };
    }
    const consent = form.get("consent");
    const result =
      typeof consent === "string"
        ? await saveReplyAssistForPerson({
            personId: session.personId,
            enabled: true,
            noticeVersion: consent,
          })
        : { refused: "stale_notice" as const };
    if ("refused" in result) {
      return data({ error: t("connections:replyAssist.staleNotice") }, { status: 409 });
    }
    return { ok: true as const, saved: "reply-assist" as const };
  }
  return data({ error: t("connections:invalidSubmission") }, { status: 400 });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the tab (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
