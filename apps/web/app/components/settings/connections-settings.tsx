import { useId } from "react";
import { useTranslation } from "react-i18next";
import { type FetcherWithComponents, Form, useFetcher, useSearchParams } from "react-router";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Confirm } from "../ui/confirm";
import { EmptyState } from "../ui/empty-state";
import { isTransportFailed } from "../../lib/transport-failure";
import { SendFailedBanner } from "../ui/send-failed-banner";

/** Keep calendar connections separate from the connected agents and their credentials. */

export interface ConnectionsSettingsData {
  /** The calendar group's token-free slice (ADR-0169); unconfigured hides the group entirely. */
  calendar: {
    configured: boolean;
    connections: ReadonlyArray<{ id: string; email: string; invalid: boolean }>;
  };
}

/** The connect kick-off is a DOCUMENT navigation — an external 303 is not a fetcher's to follow. */
const CALENDAR_START_ACTION = "/settings/connections/google-calendar/start";

/** The callback's presentation hints (`?calendar=` / `?calendar_error=`) — never an error detail. */
type CalendarCallbackFailure = "denied" | "policy" | "exchange";

function isCalendarCallbackFailure(rawFailure: string | null) {
  return rawFailure === "denied" || rawFailure === "policy" || rawFailure === "exchange";
}

/**
 * The settings modal's calendar group (ADR-0169): connected
 * accounts with one-press disconnect (reconnecting is cheap and reversible —
 * deliberately NOT the keys' two-step revoke), an add-another lane, and the
 * reconnect path for refresh-dead rows. Rendered only when the env pair is
 * set — a dark deployment shows no dead lane. Exported for the STAFF
 * connections tab: the same body verbatim, only the document-POST
 * start path differs per realm (`startAction`).
 * The group has one send: the pressed Disconnect spins and keeps its focus,
 * the other rows' wait. The answer takes the row, and its hand, off the page;
 * the group is a frame and takes the focus that hand dropped — the next Tab
 * is the first row left, or the connect verb when none is (§12).
 */
export function CalendarGroup({
  calendar,
  action,
  startAction = CALENDAR_START_ACTION,
}: {
  calendar: ConnectionsSettingsData["calendar"];
  action: string;
  /** The realm's connect kick-off route (document POST; candidate default). */
  startAction?: string;
}) {
  const { t } = useTranslation("connections");
  const [searchParams] = useSearchParams();
  const disconnectFetcher = useFetcher<{ ok?: true; error?: string }>();
  const disconnected = disconnectFetcher.data !== undefined && "ok" in disconnectFetcher.data;
  const disconnectErrored =
    disconnectFetcher.data !== undefined && "error" in disconnectFetcher.data;
  const busy = disconnectFetcher.state !== "idle";
  const sendingId = busy ? disconnectFetcher.formData?.get("id") : undefined;
  const headingId = useId();

  // Literal keys so the i18n extractor can discover them.
  const failureText: Record<CalendarCallbackFailure, string> = {
    denied: t("calendar.errors.denied"),
    policy: t("calendar.errors.policy"),
    exchange: t("calendar.errors.exchange"),
  };
  const rawFailure = searchParams.get("calendar_error");
  const failure = isCalendarCallbackFailure(rawFailure) ? rawFailure : null;
  // The connect banner is a landing state; a later disconnect in the same
  // visit supersedes it (the URL parameter outlives the connection).
  const justConnected = searchParams.get("calendar") === "connected" && !disconnected;

  return (
    <section
      {...LIST_FRAME_PROPS}
      aria-labelledby={headingId}
      className="space-y-3 outline-none"
      onSubmitCapture={watchHandPressedInSection}
      data-testid="connections-calendar-group"
    >
      <div>
        <h2 id={headingId} className="m-0 font-semibold text-fg text-section">
          {t("calendar.heading")}
        </h2>
      </div>

      {justConnected ? (
        <Banner variant="success" data-testid="calendar-connected-banner">
          {t("calendar.connected")}
        </Banner>
      ) : null}
      {failure !== null ? (
        <Banner variant="error" data-testid="calendar-error-banner">
          {failureText[failure]}
        </Banner>
      ) : null}
      {disconnected ? (
        <Banner variant="success" data-testid="calendar-disconnected-banner">
          {t("calendar.disconnected")}
        </Banner>
      ) : null}
      {disconnectErrored ? (
        <Banner variant="error" data-testid="calendar-disconnect-error">
          {(disconnectFetcher.data as { error: string }).error}
        </Banner>
      ) : null}
      {isTransportFailed(disconnectFetcher.data) ? (
        <SendFailedBanner failed={disconnectFetcher.data} />
      ) : null}

      {calendar.connections.length === 0 ? (
        <Form method="post" action={startAction} reloadDocument>
          <Button type="submit" data-testid="calendar-connect">
            {t("calendar.connectFirst")}
          </Button>
        </Form>
      ) : (
        <>
          <ul className="flex list-none flex-col p-0">
            {calendar.connections.map((connection) => (
              <li
                key={connection.id}
                className="flex flex-wrap items-center gap-3 border-border-soft border-t py-3 first:border-t-0"
                data-testid={`calendar-connection-${connection.id}`}
              >
                {/*
                  The name's column never shrinks under its longest word:
                  where that word and the buttons do not fit one line, the
                  row wraps and the buttons move under the name. A word wider
                  than the whole row (an address) breaks inside the column,
                  which the row's own width caps.
                */}
                <div
                  className="wrap-break-word max-w-full flex-1"
                  data-testid={`calendar-name-${connection.id}`}
                >
                  <p className="m-0 font-medium text-fg text-sub">
                    {t("calendar.rowTitle", { email: connection.email })}
                  </p>
                  <p className="m-0 mt-0.5 text-fg-faint text-sub">{t("calendar.rowNote")}</p>
                  {connection.invalid ? (
                    <p
                      className="m-0 mt-0.5 text-error-text text-sub"
                      data-testid={`calendar-invalid-${connection.id}`}
                    >
                      {t("calendar.invalidNote")}
                    </p>
                  ) : null}
                </div>
                {/* One or two buttons, moving as one set. */}
                <div
                  className="flex flex-wrap items-center gap-3"
                  data-testid={`calendar-actions-${connection.id}`}
                >
                  {connection.invalid ? (
                    // The recovery IS the connect flow: the same account's grant
                    // upserts over the dead row (ADR-0148's rule against silent failures).
                    <Form method="post" action={startAction} reloadDocument className="inline-flex">
                      <Button
                        type="submit"
                        size="sm"
                        data-testid={`calendar-reconnect-${connection.id}`}
                      >
                        {t("calendar.reconnect")}
                      </Button>
                    </Form>
                  ) : null}
                  <disconnectFetcher.Form method="post" action={action} className="inline-flex">
                    <input type="hidden" name="_action" value="calendar-disconnect" />
                    <input type="hidden" name="id" value={connection.id} />
                    <Button
                      type="submit"
                      size="sm"
                      busy={sendingId === connection.id}
                      disabled={busy}
                      data-testid={`calendar-disconnect-${connection.id}`}
                    >
                      {t("calendar.disconnect")}
                    </Button>
                  </disconnectFetcher.Form>
                </div>
              </li>
            ))}
          </ul>
          {/* The ghost hover frame keeps this gap from the last row's buttons. */}
          <Form method="post" action={startAction} reloadDocument className="mt-2">
            <Button
              type="submit"
              size="sm"
              variant="ghost"
              className="text-wire-text"
              data-testid="calendar-connect-another"
            >
              {t("calendar.connectAnother")}
            </Button>
          </Form>
        </>
      )}
    </section>
  );
}

/**
 * The tab's empty-state glyph: two link halves drawn with the wire/ink
 * tokens only (the `PrivacyShieldGlyph` precedent). Decoration for the
 * `EmptyState` `visual` slot — the slot renders aria-hidden, so the copy
 * stays the sole carrier of meaning.
 */
function ConnectLinkGlyph() {
  return (
    <span className="grid size-12 place-items-center rounded-full bg-ink-tint">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="size-6 text-wire"
      >
        <path d="M10.5 13.5a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1.5 1.5" />
        <path d="M13.5 10.5a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1.5-1.5" />
      </svg>
    </span>
  );
}

/** Two-step inline revoke (the profile-delete precedent): the first click only
 * opens the confirm — nothing is written until the explicit confirm submits.
 * Shared by the key rows and the OAuth rows — same anatomy, only the hidden
 * form fields and the testid handle differ. `className` reaches the open
 * confirm only; the resting button never carries it. A host that lays the
 * strip out itself (the key table's row, whose fourth cell widens while the
 * confirm is open) controls the arming through `armed`/`onArmedChange`;
 * the rows that need no such knowledge leave both out. The question stays
 * open until the answer, so the confirming hand wears the send itself:
 * `sending` spins the pressed row's hand, which keeps its focus and drops a
 * second press, and `busy` holds every row's hands for the list's one send
 * (§8). A row whose revoke takes more with it hands in its own `question`. */
export function RevokeCell({
  fetcher,
  action,
  name,
  testId,
  fields,
  className,
  question,
  armed,
  onArmedChange,
  busy = false,
  sending = false,
}: {
  fetcher: FetcherWithComponents<unknown>;
  action: string;
  name: string;
  testId: string;
  fields: Record<string, string>;
  className?: string;
  /** Replaces the shared question for a row whose revoke also deletes something. */
  question?: string;
  armed?: boolean;
  onArmedChange?: (armed: boolean) => void;
  /** The list's one send is in flight: no row's hand takes a press. */
  busy?: boolean;
  /** This row's own send is the one in flight. */
  sending?: boolean;
}) {
  const { t } = useTranslation("connections");
  return (
    <Confirm
      className={className}
      armed={armed}
      onArmedChange={onArmedChange}
      variant="danger"
      trigger={
        <Button size="sm" variant="danger" disabled={busy} data-testid={`revoke-start-${testId}`}>
          {t("revoke")}
        </Button>
      }
      question={question ?? t("revokeConfirmQuestion", { name })}
    >
      <fetcher.Form method="post" action={action} className="inline-flex">
        {Object.entries(fields).map(([field, value]) => (
          <input key={field} type="hidden" name={field} value={value} />
        ))}
        <Button
          type="submit"
          size="sm"
          variant="danger"
          busy={sending}
          disabled={busy}
          data-testid={`revoke-submit-${testId}`}
        >
          {t("revokeConfirm")}
        </Button>
      </fetcher.Form>
    </Confirm>
  );
}

/**
 * The tab's honest unavailable face for an unconfigured calendar env. One
 * function so both realms draw the same DOM: the candidate body when its
 * calendar is dark, and the STAFF body when it has nothing else to show
 * (no calendar, no configured source). Deployment configuration is nobody's
 * to fix from settings, so the face offers no next action.
 */
export function CalendarUnavailableState() {
  const { t } = useTranslation("connections");
  return (
    <EmptyState
      title={t("calendar.unavailableTitle")}
      description={t("calendar.unavailableDescription")}
      visual={<ConnectLinkGlyph />}
      // empty-action-none: deployment configuration has no in-app recovery action in either realm.
      action={null}
      frame={false}
      data-testid="connections-calendar-unavailable"
    />
  );
}

export function ConnectionsSettings({
  data,
  action,
}: {
  data: ConnectionsSettingsData;
  action: string;
}) {
  return data.calendar.configured ? (
    <CalendarGroup calendar={data.calendar} action={action} />
  ) : (
    <CalendarUnavailableState />
  );
}
