import type { ImportConnectorProvider } from "@matchwire/schema";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Form, useFetcher, useSearchParams } from "react-router";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Confirm } from "../ui/confirm";
import { CalendarGroup, CalendarUnavailableState } from "./connections-settings";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { isTransportFailed } from "../../lib/transport-failure";

/**
 * The STAFF settings modal's connections tab body: the calendar
 * group — the candidate body verbatim, only the document-POST start path is
 * this realm's own — and the outbound source connections (Google Drive /
 * Notion, ADR-0148). Both sections follow the dark-lane posture: an
 * unconfigured calendar env or a provider without its env pair renders
 * nothing. When BOTH are dark a member sees the candidate tab's honest
 * unavailable face (D-185) instead of a blank panel. An evaluator's wire
 * arrives empty regardless of the deployment (they hold neither a calendar
 * surface nor the import lane), and the face's "this environment has no
 * calendar integration" would be a role fact dressed as a deployment fact,
 * so the evaluator tab stays empty — the one role read this body makes.
 * Sources are ORG assets (ADR-0148): the section
 * says so in one honest line, and every full staff member may connect or
 * disconnect.
 */

export interface StaffConnectionsSettingsData {
  /** Presentation-only mirror of the loader's role read (both sections stay dark for evaluators). */
  isEvaluator: boolean;
  calendar: {
    configured: boolean;
    connections: ReadonlyArray<{ id: string; email: string; invalid: boolean }>;
  };
  /** Token-free connector views — CONFIGURED providers only (dark rows never render). */
  connectors: ReadonlyArray<{
    provider: ImportConnectorProvider;
    connection: { accountLabel: string; invalid: boolean } | null;
  }>;
}

/**
 * The staff OAuth callback uses the same route prefix. Keep the registered redirect URI
 * in sync if the staff route moves.
 */
const STAFF_CALENDAR_START_ACTION = "/org/settings/connections/google-calendar/start";

/** The connector kick-off is a DOCUMENT navigation — an external 303 is not a fetcher's to follow. */
const CONNECTOR_START_ACTION = "/org/settings/connector-start";

/** One provider's document-POST kick-off form (connect and reconnect share it). */
function ConnectorStartForm({
  provider,
  label,
  testId,
}: {
  provider: ImportConnectorProvider;
  label: string;
  testId: string;
}) {
  return (
    <Form method="post" action={CONNECTOR_START_ACTION} reloadDocument className="inline-flex">
      <input type="hidden" name="provider" value={provider} />
      <Button type="submit" size="sm" data-testid={testId}>
        {label}
      </Button>
    </Form>
  );
}

/**
 * The outbound source section: one row per configured
 * provider — label, account line (or the honest unconnected line), and the
 * right-edge verb: connect (document POST) or the armed two-step disconnect.
 * The section has one send: the confirming hand that was pressed spins and
 * keeps its focus, the other rows' disconnect hands wait. The answer swaps
 * the question for the connect verb and takes the hand off the page; the
 * section is a frame and takes the focus it dropped, never the connect verb
 * itself (§12).
 */
function SourcesGroup({
  connectors,
  action,
}: {
  connectors: StaffConnectionsSettingsData["connectors"];
  action: string;
}) {
  const { t } = useTranslation("connections");
  const [searchParams] = useSearchParams();
  const disconnectFetcher = useFetcher<{ ok?: true; error?: string }>();
  const disconnected = disconnectFetcher.data !== undefined && "ok" in disconnectFetcher.data;
  const disconnectErrored =
    disconnectFetcher.data !== undefined && "error" in disconnectFetcher.data;
  const busy = disconnectFetcher.state !== "idle";
  const sendingProvider = busy ? disconnectFetcher.formData?.get("provider") : undefined;
  const headingId = useId();

  // Literal keys so the i18n extractor can discover them (closed provider
  // vocabulary — the catalog side is a preserve pattern).
  const providerNames: Record<ImportConnectorProvider, string> = {
    google_drive: t("sources.provider.google_drive"),
    notion: t("sources.provider.notion"),
  };
  const rawConnected = searchParams.get("connected");
  const justConnected = connectors.find(
    (card) => card.provider === rawConnected && card.connection !== null,
  );
  const rawFailure = searchParams.get("connector_error");
  const failure = rawFailure === "denied" || rawFailure === "exchange" ? rawFailure : null;
  const failureText: Record<"denied" | "exchange", string> = {
    denied: t("sources.errors.denied"),
    exchange: t("sources.errors.exchange"),
  };

  return (
    <section
      {...LIST_FRAME_PROPS}
      aria-labelledby={headingId}
      className="space-y-3 outline-none"
      onSubmitCapture={watchHandPressedInSection}
      data-testid="sources-group"
    >
      <div>
        <h2 id={headingId} className="m-0 font-semibold text-fg text-section">
          {t("sources.heading")}
        </h2>
        {/* The honest asymmetry line (OQ1): an org asset living in personal
            settings says so — connecting here shares the source org-wide.
            The heading and the provider rows say the rest (D-185). */}
        <p className="m-0 mt-0.5 text-fg-faint text-sub" data-testid="sources-shared-note">
          {t("sources.sharedNote")}
        </p>
      </div>

      {justConnected !== undefined && !disconnected ? (
        <Banner variant="success" data-testid="sources-connected-banner">
          {t("sources.connectedBanner", { provider: providerNames[justConnected.provider] })}
        </Banner>
      ) : null}
      {failure !== null ? (
        <Banner variant="error" data-testid="sources-error-banner">
          {failureText[failure]}
        </Banner>
      ) : null}
      {disconnected ? (
        <Banner variant="success" data-testid="sources-disconnected-banner">
          {t("sources.disconnectedBanner")}
        </Banner>
      ) : null}
      {disconnectErrored ? (
        <Banner variant="error" data-testid="sources-disconnect-error">
          {(disconnectFetcher.data as { error: string }).error}
        </Banner>
      ) : null}
      {isTransportFailed(disconnectFetcher.data) ? (
        <SendFailedBanner failed={disconnectFetcher.data} />
      ) : null}

      <ul className="flex list-none flex-col p-0">
        {connectors.map((card) => {
          const name = providerNames[card.provider];
          return (
            <li
              key={card.provider}
              className="flex flex-wrap items-center gap-3 border-border-soft border-t py-3 first:border-t-0"
              data-testid={`source-row-${card.provider}`}
            >
              {/*
                The name's column never shrinks under its longest word: where
                that word and the buttons do not fit one line, the row wraps
                and the buttons move under the name. A word wider than the
                whole row (an account's address, a workspace's name) breaks
                inside the column, which the row's own width caps.
              */}
              <div
                className="wrap-break-word max-w-full flex-1"
                data-testid={`source-name-${card.provider}`}
              >
                <p className="m-0 font-medium text-fg text-sub">{name}</p>
                <p className="m-0 mt-0.5 text-fg-faint text-sub">
                  {card.connection === null
                    ? t("sources.notConnected")
                    : card.connection.accountLabel}
                </p>
                {card.connection?.invalid ? (
                  <p
                    className="m-0 mt-0.5 text-error-text text-sub"
                    data-testid={`source-invalid-${card.provider}`}
                  >
                    {t("sources.invalidNote")}
                  </p>
                ) : null}
              </div>
              {/*
                One or two buttons, moving as one set. Once the disconnect
                confirmation is open the set stops being a box, so the strip
                is the row's own child again and takes a line of its own at
                the row's full width.
              */}
              <div
                className="flex flex-wrap items-center gap-3 has-data-confirm-armed:contents"
                data-testid={`source-actions-${card.provider}`}
              >
                {card.connection === null ? (
                  <ConnectorStartForm
                    provider={card.provider}
                    label={t("sources.connect")}
                    testId={`source-connect-${card.provider}`}
                  />
                ) : (
                  <>
                    {card.connection.invalid ? (
                      // The recovery IS the connect flow: the same provider's
                      // grant upserts over the dead row (ADR-0148).
                      <ConnectorStartForm
                        provider={card.provider}
                        label={t("sources.reconnect")}
                        testId={`source-reconnect-${card.provider}`}
                      />
                    ) : null}
                    <Confirm
                      className="w-full"
                      variant="danger"
                      trigger={
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={busy}
                          data-testid={`source-disconnect-start-${card.provider}`}
                        >
                          {t("sources.disconnect")}
                        </Button>
                      }
                      question={t("sources.disconnectConfirmQuestion", { provider: name })}
                    >
                      <disconnectFetcher.Form method="post" action={action} className="inline-flex">
                        <input type="hidden" name="_action" value="connector-disconnect" />
                        <input type="hidden" name="provider" value={card.provider} />
                        <Button
                          type="submit"
                          size="sm"
                          variant="danger"
                          busy={sendingProvider === card.provider}
                          disabled={busy}
                          data-testid={`source-disconnect-submit-${card.provider}`}
                        >
                          {t("sources.disconnectConfirm")}
                        </Button>
                      </disconnectFetcher.Form>
                    </Confirm>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function StaffConnectionsSettings({
  data,
  action,
}: {
  data: StaffConnectionsSettingsData;
  action: string;
}) {
  if (!data.calendar.configured && data.connectors.length === 0) {
    return data.isEvaluator ? null : <CalendarUnavailableState />;
  }
  return (
    <>
      {data.calendar.configured ? (
        <CalendarGroup
          calendar={data.calendar}
          action={action}
          startAction={STAFF_CALENDAR_START_ACTION}
        />
      ) : null}
      {data.connectors.length > 0 ? (
        <SourcesGroup connectors={data.connectors} action={action} />
      ) : null}
    </>
  );
}
