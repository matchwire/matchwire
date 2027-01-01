import { settingsAiKeysPoint } from "@matchwire/edition";
import { useTranslation } from "react-i18next";
import { type ConnectProduct, ConnectCardBody } from "../connect-card";
import { FragmentPoint, webFragmentData } from "../fragment-point";
import { formatDate as intlDate } from "../../lib/intl-format";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import type { DelegationLedgerData } from "./delegation-ledger";
import type { ReplyAssistSettingData } from "./reply-assist-setting";
import { DeliveryEndpointsList, type DeliveryEndpointView } from "./delivery-endpoints-list";
import { OAuthConnectionsList, type OAuthConnectionView } from "./oauth-connections-list";

/**
 * Limit this tab to the candidate's AI connections and what they leave
 * behind. Calendar accounts have their own connection controls. The delivery
 * endpoints stand directly under the connected AIs, because an app sets one
 * up and revoking the app deletes it; they are listed whether or not a
 * connection is still there, because an endpoint can outlive every
 * connection (D-476).
 */

export interface AiSettingsData {
  oauthConnections: ReadonlyArray<OAuthConnectionView>;
  /** Every delivery endpoint the person has, whichever app registered it. */
  deliveryEndpoints: ReadonlyArray<DeliveryEndpointView>;
  /** Rendered by the coordinator tab (`settings-modal.tsx`), not by `AiSettings`. */
  ledger: DelegationLedgerData;
  /** Rendered by the coordinator tab too: the person's consent to reply assistance (ADR-0281). */
  replyAssist: ReplyAssistSettingData;
  mcpUrl: string | null;
  docsUrls: Record<ConnectProduct, string | null>;
}

export function AiSettings({ data, action }: { data: AiSettingsData; action: string }) {
  const { t, i18n } = useTranslation("connections");
  const timeZone = useDeviceTimeZone();
  const formatDate = (iso: string) => intlDate(new Date(iso), timeZone, i18n.language);
  const { oauthConnections, deliveryEndpoints, mcpUrl, docsUrls } = data;
  const endpointCountByClient: Record<string, number> = {};
  for (const { registrant } of deliveryEndpoints) {
    if (registrant.kind !== "app") continue;
    endpointCountByClient[registrant.clientId] =
      (endpointCountByClient[registrant.clientId] ?? 0) + 1;
  }

  return (
    <>
      {oauthConnections.length > 0 ? (
        <OAuthConnectionsList
          connections={oauthConnections}
          action={action}
          formatDate={formatDate}
          deletesEndpoints
          endpointCountByClient={endpointCountByClient}
        />
      ) : null}

      {deliveryEndpoints.length > 0 ? (
        <DeliveryEndpointsList
          endpoints={deliveryEndpoints}
          action={action}
          formatDate={formatDate}
        />
      ) : null}

      <FragmentPoint
        point={settingsAiKeysPoint}
        data={webFragmentData(settingsAiKeysPoint, data)}
      />

      <section
        // The @container makes the body's two-column split read THIS
        // section's width (the card frame usually provides it).
        className="@container space-y-3"
        aria-label={t("connect.heading")}
        data-testid="ai-connect-guide"
      >
        <div>
          <h2 className="m-0 font-semibold text-fg text-section">{t("connect.heading")}</h2>
        </div>
        {/* The delegation surface is the coordinator tab's ledger, one rail
            stop up; the body carries no intro, no CLI note and no delegation
            note (D-080). */}
        <ConnectCardBody mcpUrl={mcpUrl} docsUrls={docsUrls} />
      </section>
    </>
  );
}
