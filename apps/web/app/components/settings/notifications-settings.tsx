import {
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  type CandidateNotificationPreferenceKind,
  isSmsNotificationKind,
  type NotificationExternalChannel,
} from "@matchwire/schema";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { formatDate } from "../../lib/intl-format";
import { isTransportFailed } from "../../lib/transport-failure";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { LIST_FRAME_PROPS, watchHandPressedInSection } from "../ui/answer-leave-focus";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { SendFailedBanner } from "../ui/send-failed-banner";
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

/**
 * The settings modal's notifications tab body: the kind×channel matrix, the
 * honest unconfigured-mail note, and the per-browser Web Push opt-in. An
 * unconfigured push channel (VAPID unset) leaves an honest nearby reason;
 * deployment configuration is not presented as a broken control.
 * The push column additionally gates on THIS browser's subscription state:
 * delivery requires the preference AND a live subscription, so while the
 * browser is unsubscribed the cells show an honest OFF whose only operation
 * launches the subscribe flow, chaining that kind's preference write after
 * success — never a saved "on" that cannot arrive.
 * Writes go through fetchers to `action` (the settings resource route), so
 * hosting inside an overlay never navigates. The service-worker detection
 * effect gates on `active` — the modal keeps every tab body mounted for
 * switch stability, so "the probe never runs while hidden or
 * closed" is carried by the active gate, not by mounting.
 * The mechanics live in `./notification-push` (shared with the staff tab); this body owns only
 * the candidate row set and arrangement.
 */

export interface NotificationsSettingsData {
  preferences: Record<
    CandidateNotificationPreferenceKind,
    Record<NotificationExternalChannel, boolean>
  >;
  emailConfigured: boolean;
  pushConfigured: boolean;
  /** Hide the whole column when SMS delivery is unavailable. */
  smsConfigured: boolean;
  /**
   * The number's STATE — never the number itself. `contact` renders the
   * toggle, `none` asks for verification, and `auth_only` offers to enable contact use
   * (ruling A: an auth-only number is not a delivery target — D-033).
   */
  smsPhone: "contact" | "auth_only" | "none";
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

export function NotificationsSettings({
  data,
  action,
  active = true,
}: {
  data: NotificationsSettingsData;
  action: string;
  /** False while another settings tab is active (this body stays mounted). */
  active?: boolean;
}) {
  const { t, i18n } = useTranslation("notifications");
  const {
    preferences,
    emailConfigured,
    pushConfigured,
    smsConfigured,
    smsPhone,
    vapidPublicKey,
    subscriptions,
  } = data;
  // One shared write fetcher for matrix toggles and row removals; its typed
  // 400 shows in the single banner slot the page always had.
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
  const [launchingKind, setLaunchingKind] = useState<CandidateNotificationPreferenceKind | null>(
    null,
  );
  const launchingRef = useRef(false);

  // Toggle-on from an unsubscribed browser = ONE operation: the shared
  // subscribe flow, then — only on success — that kind's ordinary preference
  // write through the shared toggle fetcher (a 400 lands in the banner slot
  // like any toggle's). Denial or failure writes nothing.
  async function launchSubscribe(kind: CandidateNotificationPreferenceKind): Promise<void> {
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
  const kindLabels: Record<CandidateNotificationPreferenceKind, string> = {
    proposal_received: t("kinds.proposal_received"),
    mutual_interest: t("kinds.mutual_interest"),
    interview_schedule_updated: t("kinds.interview_schedule_updated"),
    candidacy_stage_changed: t("kinds.candidacy_stage_changed"),
    message_received: t("kinds.message_received"),
    interview_completed: t("kinds.interview_completed"),
    interview_reminder: t("kinds.interview_reminder"),
    interview_slot_response_nudge: t("kinds.interview_slot_response_nudge"),
    agreement_recorded: t("kinds.agreement_recorded"),
    material_request_received: t("kinds.material_request_received"),
  };

  // A column takes width whether it holds switches or notes: every drawn
  // channel column counts.
  const shape = notificationTableShape(1 + (pushConfigured ? 1 : 0) + (smsConfigured ? 1 : 0));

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
      {/* A toggle or removal cut off before the verdict: the pressed cell is
          still here and is its own retry (D-248); the saved toast reads `ok`
          and stays silent. */}
      {isTransportFailed(toggleFetcher.data) ? (
        <SendFailedBanner failed={toggleFetcher.data} />
      ) : null}

      {emailConfigured ? null : (
        <p className="text-fg-faint text-sub" data-testid="email-not-configured">
          {t("emailNotConfigured")}
        </p>
      )}

      {pushEnabled ? null : (
        <p
          id="push-unavailable-reason"
          className="text-fg-faint text-sub"
          data-testid="push-not-configured"
        >
          {t("push.notConfigured")}
        </p>
      )}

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
              {smsConfigured ? (
                <TableHeaderCell
                  className={
                    smsPhone === "contact" ? NOTIFICATION_SWITCH_HEADING_CLASSES : undefined
                  }
                >
                  {t("table.sms")}
                </TableHeaderCell>
              ) : null}
            </TableRow>
          </TableHead>
          <TableBody className={shape.body}>
            {CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.map((kind) => (
              <TableRow key={kind} data-testid={`notification-row-${kind}`} className={shape.row}>
                <TableCell className={shape.kindCell}>
                  <span className="text-fg">{kindLabels[kind]}</span>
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
                      enabled={preferences[kind].email}
                      label={t("toggleEmail", { kind: kindLabels[kind] })}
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
                        enabled={preferences[kind].push}
                        label={t("togglePush", { kind: kindLabels[kind] })}
                      />
                    ) : (
                      <GatedPushToggle
                        kind={kind}
                        enabled={preferences[kind].push}
                        label={t("togglePush", { kind: kindLabels[kind] })}
                        state={push.state}
                        pending={push.pending}
                        launchingKind={launchingKind}
                        onLaunch={(launched) => void launchSubscribe(launched)}
                      />
                    )}
                  </TableCell>
                ) : null}
                {smsConfigured ? (
                  <TableCell
                    className={isSmsNotificationKind(kind) ? shape.channelCell : shape.blankCell}
                  >
                    {isSmsNotificationKind(kind) ? (
                      <NotificationChannelWord shape={shape}>
                        {t("table.sms")}
                      </NotificationChannelWord>
                    ) : null}
                    {isSmsNotificationKind(kind) ? (
                      smsPhone === "contact" ? (
                        <PreferenceToggle
                          fetcher={toggleFetcher}
                          action={action}
                          kind={kind}
                          channel="sms"
                          enabled={preferences[kind].sms}
                          label={t("toggleSms", { kind: kindLabels[kind] })}
                        />
                      ) : (
                        // A static note, not a control (mock canon): the number
                        // face is the settings modal's account tab, one step
                        // away — never a second entry point here.
                        <span className="text-fg-faint text-sub" data-testid={`sms-note-${kind}`}>
                          {smsPhone === "none"
                            ? t("smsAfterVerification")
                            : t("smsAfterContactUse")}
                        </span>
                      )
                    ) : (
                      // Rows SMS does not serve carry an inert dash — hidden
                      // from readers (the mock canon's aria-hidden note).
                      <span className="text-fg-faint text-sub" aria-hidden="true">
                        —
                      </span>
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
