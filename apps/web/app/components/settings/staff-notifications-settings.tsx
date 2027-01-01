import type {
  NotificationExternalChannel,
  StaffNotificationPreferenceKind,
} from "@matchwire/schema";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { formatDate } from "../../lib/intl-format";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeaderCell, TableRow } from "../ui/table";
import {
  BrowserPushControl,
  GatedPushToggle,
  NOTIFICATION_SWITCH_HEADING_CLASSES,
  NotificationChannelWord,
  NotificationTableBox,
  notificationTableShape,
  PreferenceToggle,
  useBrowserPush,
  useNotificationSavedToast,
} from "./notification-push";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { isTransportFailed } from "../../lib/transport-failure";

/**
 * The STAFF settings modal's notifications tab body: the staff
 * kind×channel matrix whose ROWS come from the loader — the same pure
 * function (`staffNotificationPreferenceRowsFor`) the action's refusal
 * consults, so a switch for a kind this person cannot receive never renders
 * (P14: evaluators see only the evaluation row). The lines a loaded EE module
 * added follow the core rows, under the names the server sends. The push
 * column and section reuse the candidate tab's shipped mechanics verbatim
 * (`./notification-push` — honest OFF, subscribe-launch gate, one machine),
 * with two staff-canon differences: no above-table gate-note slot (v7-1 —
 * the push section's state line alone speaks), and the two-line browser row
 * (v7-2 — agent, then the registration date beneath in the sub scale, a
 * third "last delivered" line only once a delivery succeeded (D-054), the
 * remove verb at the row's right end).
 */

export interface StaffNotificationsSettingsData {
  /** The visible rows for THIS staff member, in the canon order (server-computed). */
  rows: ReadonlyArray<StaffNotificationPreferenceKind>;
  /** Effective values for the visible rows only — never the whole matrix. */
  preferences: Record<
    StaffNotificationPreferenceKind,
    Record<NotificationExternalChannel, boolean>
  >;
  /** The lines a loaded EE module added, named in the reader's language. */
  addedRows: ReadonlyArray<{ key: string; label: string; email: boolean; push: boolean }>;
  emailConfigured: boolean;
  pushConfigured: boolean;
  vapidPublicKey: string | null;
  subscriptions: ReadonlyArray<{
    id: string;
    endpoint: string;
    userAgent: string | null;
    createdAt: string;
    /** ISO of the last successful delivery; null = never delivered. */
    lastUsedAt: string | null;
    disabledAt: string | null;
  }>;
}

export function StaffNotificationsSettings({
  data,
  action,
  active = true,
}: {
  data: StaffNotificationsSettingsData;
  action: string;
  /** False while another settings tab is active (this body stays mounted). */
  active?: boolean;
}) {
  const { t, i18n } = useTranslation("notifications");
  const {
    rows,
    preferences,
    addedRows,
    emailConfigured,
    pushConfigured,
    vapidPublicKey,
    subscriptions,
  } = data;
  // One shared write fetcher for matrix toggles and row removals; its typed
  // 400 shows in the single banner slot the body always has.
  const toggleFetcher = useFetcher<{ error?: string }>();
  const errored = toggleFetcher.data !== undefined && "error" in toggleFetcher.data;
  useNotificationSavedToast(toggleFetcher.data);
  // The registered browser whose removal is in flight on the shared fetcher:
  // its row's hand spins and keeps the focus, the other rows' wait (§8).
  const removing =
    toggleFetcher.state !== "idle" && toggleFetcher.formData?.get("_action") === "unsubscribe"
      ? String(toggleFetcher.formData.get("endpoint") ?? "")
      : null;
  const timeZone = useDeviceTimeZone();
  const pushEnabled = pushConfigured && vapidPublicKey !== null;
  // ONE machine instance feeds the matrix cells and the push section alike.
  // The section takes the focus when its pressed hand leaves with the answer (§12).
  const pushHeadingId = useId();
  const push = useBrowserPush({
    action,
    vapidKey: vapidPublicKey,
    subscriptions,
    active: active && pushEnabled,
  });
  const [launchingKind, setLaunchingKind] = useState<string | null>(null);
  const launchingRef = useRef(false);

  // Toggle-on from an unsubscribed browser = ONE operation: the shared
  // subscribe flow, then — only on success — that kind's ordinary preference
  // write through the shared toggle fetcher (a 400 lands in the banner slot
  // like any toggle's). Denial or failure writes nothing.
  async function launchSubscribe(kind: string): Promise<void> {
    if (launchingRef.current || push.pending) return;
    launchingRef.current = true;
    setLaunchingKind(kind);
    try {
      const subscribed = await push.subscribe();
      if (subscribed) {
        toggleFetcher.submit(
          { _action: "set", kind, channel: "push", enabled: "true" },
          { method: "post", action },
        );
      }
    } finally {
      launchingRef.current = false;
      setLaunchingKind(null);
    }
  }

  // Use literal keys because the extraction tool cannot discover `kinds.${kind}`.
  const kindLabels: Record<StaffNotificationPreferenceKind, string> = {
    mutual_interest: t("kinds.mutual_interest"),
    interview_schedule_updated: t("kinds.interview_schedule_updated"),
    interview_reminder: t("kinds.interview_reminder"),
    interview_completed: t("kinds.interview_completed"),
    candidacy_advance_pending: t("kinds.candidacy_advance_pending"),
    evaluation_requested: t("kinds.evaluation_requested"),
    message_received: t("kinds.message_received"),
    proposal_requested: t("kinds.proposal_requested"),
    agreement_answered: t("kinds.agreement_answered"),
  };

  const lines = [
    ...rows.map((kind) => ({
      kind: kind as string,
      label: kindLabels[kind],
      email: preferences[kind].email,
      push: preferences[kind].push,
    })),
    ...addedRows.map(({ key, ...line }) => ({ kind: key, ...line })),
  ];

  // A column takes width whether it holds switches or notes: every drawn
  // channel column counts.
  const shape = notificationTableShape(1 + (pushConfigured ? 1 : 0));

  return (
    <>
      <h2 className="font-semibold text-fg text-section" data-testid="notifications-heading">
        {t("heading")}
      </h2>

      {errored ? (
        <Banner variant="error" data-testid="notifications-error">
          {(toggleFetcher.data as { error: string }).error}
        </Banner>
      ) : null}
      {isTransportFailed(toggleFetcher.data) ? (
        <SendFailedBanner failed={toggleFetcher.data} />
      ) : null}

      {emailConfigured ? null : (
        <p className="text-fg-faint text-sub" data-testid="email-not-configured">
          {t("emailNotConfigured")}
        </p>
      )}

      {/* Deliberately NO above-table gate-note slot (v7-1): denied/unsupported
          reasons live in the push section's state line alone. */}

      <NotificationTableBox shape={shape}>
        <Table data-testid="notifications-table" className={shape.table}>
          <TableHead className={shape.head}>
            <TableRow>
              <TableHeaderCell>{t("table.kind")}</TableHeaderCell>
              <TableHeaderCell
                className={emailConfigured ? NOTIFICATION_SWITCH_HEADING_CLASSES : undefined}
              >
                {t("table.email")}
              </TableHeaderCell>
              {pushConfigured ? (
                <TableHeaderCell className={NOTIFICATION_SWITCH_HEADING_CLASSES}>
                  {t("table.push")}
                </TableHeaderCell>
              ) : null}
            </TableRow>
          </TableHead>
          <TableBody className={shape.body}>
            {lines.map(({ kind, label, email, push: pushOn }) => (
              <TableRow key={kind} data-testid={`notification-row-${kind}`} className={shape.row}>
                <TableCell className={shape.kindCell}>
                  <span className="text-fg">{label}</span>
                  {kind === "message_received" ? (
                    <span className="block text-fg-faint text-meta" data-testid="digest-note">
                      {t("digestNote")}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell className={shape.channelCell}>
                  <NotificationChannelWord shape={shape}>
                    {t("table.email")}
                  </NotificationChannelWord>
                  {emailConfigured ? (
                    <PreferenceToggle
                      fetcher={toggleFetcher}
                      action={action}
                      kind={kind}
                      channel="email"
                      enabled={email}
                      label={t("toggleEmail", { kind: label })}
                    />
                  ) : (
                    <span className="text-fg-faint text-sub" data-testid={`email-disabled-${kind}`}>
                      {t("channelUnavailable")}
                    </span>
                  )}
                </TableCell>
                {pushConfigured ? (
                  <TableCell className={shape.channelCell}>
                    <NotificationChannelWord shape={shape}>
                      {t("table.push")}
                    </NotificationChannelWord>
                    {push.state === "subscribed" ? (
                      <PreferenceToggle
                        fetcher={toggleFetcher}
                        action={action}
                        kind={kind}
                        channel="push"
                        enabled={pushOn}
                        label={t("togglePush", { kind: label })}
                      />
                    ) : (
                      <GatedPushToggle
                        kind={kind}
                        enabled={pushOn}
                        label={t("togglePush", { kind: label })}
                        state={push.state}
                        pending={push.pending}
                        launchingKind={launchingKind}
                        onLaunch={(launched) => void launchSubscribe(launched)}
                      />
                    )}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </NotificationTableBox>

      {pushEnabled ? (
        <section
          {...LIST_FRAME_PROPS}
          aria-labelledby={pushHeadingId}
          className="space-y-4 outline-none"
          data-testid="push-section"
        >
          {/* The heading names the CHANNEL — the verb copy belongs to the
              subscribe button alone (no duplicated wording). */}
          <h2 id={pushHeadingId} className="font-semibold text-fg text-section">
            {t("push.heading")}
          </h2>
          <BrowserPushControl machine={push} />

          {subscriptions.length > 0 ? (
            <div className="space-y-3">
              <h3 className="font-normal text-fg-faint text-sub tracking-kicker">
                {t("push.browsers.heading")}
              </h3>
              {/* Row items (P5), v7-2 form: line 1 = the agent with the remove
                  verb at the right end, line 2 = the registration date in the
                  sub scale beneath it, and — only when a delivery has
                  succeeded once — a third line "last delivered" in the same
                  scale (D-054). A never-delivered row adds nothing. */}
              <ul className="list-none p-0" data-testid="push-browsers">
                {subscriptions.map((subscription) => (
                  <li
                    key={subscription.id}
                    className="flex items-center gap-x-3 border-border-soft border-t py-2.5 first:border-t-0"
                    data-testid={`push-browser-${subscription.id}`}
                  >
                    <span className="min-w-0 flex-1">
                      {/* What the browser called itself: it breaks inside its own box. */}
                      <span
                        className="wrap-anywhere block text-fg text-meta"
                        data-testid={`push-browser-agent-${subscription.id}`}
                      >
                        {subscription.userAgent ?? t("push.browsers.unknownAgent")}
                      </span>
                      <span
                        className="block text-fg-faint text-sub"
                        data-testid={`push-browser-date-${subscription.id}`}
                      >
                        {formatDate(new Date(subscription.createdAt), timeZone, i18n.language)}
                      </span>
                      {subscription.lastUsedAt !== null ? (
                        <span
                          className="block text-fg-faint text-sub"
                          data-testid={`push-browser-last-delivered-${subscription.id}`}
                        >
                          {t("push.browsers.lastDelivered", {
                            date: formatDate(
                              new Date(subscription.lastUsedAt),
                              timeZone,
                              i18n.language,
                            ),
                          })}
                        </span>
                      ) : null}
                      {subscription.disabledAt !== null ? (
                        <span
                          className="block text-fg-faint text-sub"
                          data-testid="push-browser-disabled"
                        >
                          {t("push.browsers.disabled")}
                        </span>
                      ) : null}
                    </span>
                    <toggleFetcher.Form
                      method="post"
                      action={action}
                      className="ml-auto inline-flex"
                      onSubmit={watchHandPressedInSection}
                    >
                      <input type="hidden" name="_action" value="unsubscribe" />
                      <input type="hidden" name="endpoint" value={subscription.endpoint} />
                      <Button
                        type="submit"
                        size="sm"
                        variant="outline"
                        busy={removing === subscription.endpoint}
                        disabled={removing !== null}
                        data-testid={`push-browser-remove-${subscription.id}`}
                      >
                        {t("push.browsers.remove")}
                      </Button>
                    </toggleFetcher.Form>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
