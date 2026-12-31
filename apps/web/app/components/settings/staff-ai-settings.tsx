import { useTranslation } from "react-i18next";
import { type ConnectProduct, ConnectCardBody } from "../connect-card";
import { formatDate as intlDate } from "../../lib/intl-format";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { OAuthConnectionsList, type OAuthConnectionView } from "./oauth-connections-list";

/**
 * The STAFF settings modal's AI-agent tab body: Lane A's
 * self-service home (ADR-0175 R4), in the candidate tab's grammar (D-166).
 * While the viewer holds a connected AI, the shared connected AI list
 * leads — name, connected date, the armed two-step revoke, the honest line
 * that a connection's reach is the permissions granted at connection — and
 * leaves with its last row: no standing heading, no empty state. The connect
 * guide follows as the candidate card's BODY rendered frameless — sections
 * directly on the tab — under the shared
 * connect your AI heading with nothing between the heading and the
 * body (D-080). Personal access tokens NEVER appear here — keys live in the
 * EE bundle's developer tab (one fact, one home).
 */

export interface StaffAiSettingsData {
  mcpUrl: string | null;
  docsUrls: Record<ConnectProduct, string | null>;
  oauthConnections: ReadonlyArray<OAuthConnectionView>;
}

export function StaffAiSettings({ data, action }: { data: StaffAiSettingsData; action: string }) {
  const { t, i18n } = useTranslation("connections");
  const timeZone = useDeviceTimeZone();
  const formatDate = (iso: string) => intlDate(new Date(iso), timeZone, i18n.language);

  return (
    <>
      {data.oauthConnections.length > 0 ? (
        <OAuthConnectionsList
          connections={data.oauthConnections}
          action={action}
          formatDate={formatDate}
        />
      ) : null}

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
        <ConnectCardBody mcpUrl={data.mcpUrl} docsUrls={data.docsUrls} />
      </section>
    </>
  );
}
