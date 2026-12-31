import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { RevokeCell } from "./connections-settings";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { isTransportFailed } from "../../lib/transport-failure";

/**
 * The connected AIs (OAuth clients): a plain list, shared by the candidate
 * and the staff AI-agent tabs — both realms read the same face, the way
 * `RevokeCell` is shared. A connection carries no standing delegation — what
 * the AI may do was decided by the permissions granted on its consent screen
 *. The caller renders it only while rows exist: an empty list earns no
 * heading and no empty state, so the section leaves with its last row and the
 * revoke banner leaves with it.
 *
 * `deletesEndpoints` is the candidate list's: revoking there also deletes the
 * delivery endpoints the app registered, so the note says so and the success
 * banner counts what the answer reports. `endpointCountByClient` is how many
 * of the listed delivery endpoints each app registered: a row whose app
 * registered any asks its question with that count. The staff list leaves
 * both out and draws what it always drew.
 *
 * The list has one send. While it runs the confirming hand that was pressed
 * spins and keeps its focus, and every other hand waits. The revoked row
 * takes that hand off the page: the section is a frame, and takes the focus
 * the hand dropped — the tab panel around it does when the last row took the
 * section too (§12).
 */

export interface OAuthConnectionView {
  clientId: string;
  clientName: string | null;
  connectedAt: string;
  permissions: string[];
  usable: string[] | null;
}

export function OAuthConnectionsList({
  connections,
  action,
  formatDate,
  deletesEndpoints = false,
  endpointCountByClient = {},
}: {
  connections: ReadonlyArray<OAuthConnectionView>;
  action: string;
  formatDate: (iso: string) => string;
  /** Revoking a row here also deletes the delivery endpoints its app registered. */
  deletesEndpoints?: boolean;
  /** The listed delivery endpoints each app registered, by client id; absent means none. */
  endpointCountByClient?: Readonly<Record<string, number>>;
}) {
  const { t } = useTranslation("connections");
  const revokeFetcher = useFetcher<{ ok?: true; endpointsDeleted?: number; error?: string }>();
  const succeeded = revokeFetcher.data !== undefined && "ok" in revokeFetcher.data;
  const errored = revokeFetcher.data !== undefined && "error" in revokeFetcher.data;
  const busy = revokeFetcher.state !== "idle";
  const sendingClientId = busy ? revokeFetcher.formData?.get("clientId") : undefined;
  const endpointsDeleted = (succeeded && revokeFetcher.data?.endpointsDeleted) || 0;
  return (
    <section
      {...LIST_FRAME_PROPS}
      className="space-y-3 outline-none"
      aria-label={t("ledger.clientsHeading")}
      onSubmitCapture={watchHandPressedInSection}
      data-testid="ai-oauth-connections"
    >
      <h2 className="font-semibold text-fg text-section">{t("ledger.clientsHeading")}</h2>
      <p className="text-fg-faint text-sub" data-testid="ledger-clients-note">
        {deletesEndpoints ? t("ledger.clientsNoteWithEndpoints") : t("ledger.clientsNote")}
      </p>

      {succeeded ? (
        <Banner variant="success" data-testid="ai-connections-success">
          {endpointsDeleted > 0
            ? t("revokeSuccessWithEndpoints", { endpoints: endpointsDeleted })
            : t("revokeSuccess")}
        </Banner>
      ) : null}
      {errored ? (
        <Banner variant="error" data-testid="ai-connections-error">
          {(revokeFetcher.data as { error: string }).error}
        </Banner>
      ) : null}
      {isTransportFailed(revokeFetcher.data) ? (
        <SendFailedBanner failed={revokeFetcher.data} />
      ) : null}

      <ul className="list-none p-0">
        {connections.map((connection) => {
          const name = connection.clientName ?? t("oauthClientFallback");
          const endpoints = endpointCountByClient[connection.clientId] ?? 0;
          return (
            <li
              key={connection.clientId}
              className="flex flex-wrap items-center justify-between gap-2 border-border-soft border-t py-3 first:border-t-0"
              data-testid={`oauth-connection-row-${connection.clientId}`}
            >
              {/*
                The name's column never shrinks under its longest word: where
                that word and the revoke button do not fit one line, the row
                wraps and the button moves under the name. A word wider than
                the whole row breaks inside the column, which the row's own
                width caps.
              */}
              <div
                className="wrap-break-word max-w-full flex-1"
                data-testid={`oauth-connection-name-${connection.clientId}`}
              >
                <strong className="font-semibold text-body text-fg">{name}</strong>
                <p className="m-0 mt-0.5 text-fg-faint text-sub">
                  {t("ledger.connectedOn", { date: formatDate(connection.connectedAt) })}
                </p>
              </div>
              <div className="w-full space-y-2 wrap-anywhere text-fg-muted text-meta">
                <p className="font-semibold">{t("ledger.granted")}</p>
                <ul className="list-disc ps-5">
                  {connection.permissions.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                {connection.usable === null ? null : connection.usable.length === 0 ? (
                  <p>{t("ledger.unavailable")}</p>
                ) : (
                  <>
                    <p className="font-semibold">{t("ledger.usable")}</p>
                    <ul className="list-disc ps-5">
                      {connection.usable.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
              <RevokeCell
                className="w-full"
                fetcher={revokeFetcher}
                action={action}
                name={name}
                question={
                  endpoints > 0
                    ? t("revokeConfirmQuestionWithEndpoints", { name, endpoints })
                    : undefined
                }
                testId={`oauth-${connection.clientId}`}
                busy={busy}
                sending={sendingClientId === connection.clientId}
                fields={{ _action: "revoke-oauth", clientId: connection.clientId }}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
