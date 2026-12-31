import * as Sentry from "@sentry/node";

const QUOTA_SUSPECT_PATTERN = /quota/i;

/**
 * The worker's binding for the jobs package's `onSendFailure` seam: a
 * notification mail whose SMTP attempt ended permanent (5xx refusal or
 * exhausted retry budget) reaches Sentry — the permanent path completes the
 * job without throwing, so `job:error` never sees it. The provider's
 * over-quota reply shape is undocumented, so no `responseCode` filtering:
 * every permanent failure is captured, quota suspicion is only a tag
 * (`response`/`message` matching /quota/i). Inert without SENTRY_DSN.
 */
export function captureEmailSendFailure(error: unknown, emailDeliveryId: string): void {
  const { responseCode, response, message } = error as {
    responseCode?: unknown;
    response?: unknown;
    message?: unknown;
  };
  Sentry.captureException(error, {
    tags: {
      mail_path: "notification",
      mail_quota_suspect: QUOTA_SUSPECT_PATTERN.test(`${response ?? ""} ${message ?? ""}`),
      ...(typeof responseCode === "number" && { smtp_response_code: responseCode }),
    },
    contexts: { email_delivery: { id: emailDeliveryId } },
  });
}
