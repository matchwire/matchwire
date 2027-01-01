import { REPLY_ASSIST_NOTICE_VERSION } from "@matchwire/schema";
import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { isTransportFailed } from "../../lib/transport-failure";
import { ReplyAssistNoticeBody } from "../reply-assist-notice";
import { Banner } from "../ui/banner";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { Switch } from "../ui/switch";
import { toast } from "../ui/toast";

/**
 * The reply assistance setting (ADR-0281, D-489): whether matchwire prepares
 * a reply draft when a company's message arrives, as an on/off switch with
 * its state in words, under the notice of what turning it on sends to the
 * model provider. The notice sits in the section itself, so turning the
 * switch on here is a consent to a text the person can read, and the request
 * carries that text's version. Off, nothing of a company's message is sent;
 * receiving, replying and notifications stay as they are. State is the
 * SERVER's: `aria-checked` renders the revalidated loader state, never an
 * optimistic flip, and a refusal lands in the section's Banner (the
 * delegation ledger's stance).
 */

export interface ReplyAssistSettingData {
  /** True while the person's consent stands for the notice in force. */
  enabled: boolean;
}

export function ReplyAssistSetting({
  replyAssist,
  action,
}: {
  replyAssist: ReplyAssistSettingData;
  action: string;
}) {
  const { t } = useTranslation("connections");
  const labelId = useId();
  const saveFetcher = useFetcher<{ ok?: true; error?: string }>();
  // The flag goes up in the hand that sends, never on a render of the
  // in-flight state (the delegation ledger's reason).
  const savePendingRef = useRef(false);
  useEffect(() => {
    if (
      saveFetcher.state === "submitting" ||
      !savePendingRef.current ||
      saveFetcher.data === undefined
    )
      return;
    savePendingRef.current = false;
    if ("ok" in saveFetcher.data) toast({ title: t("replyAssist.savedToast") });
  }, [saveFetcher.state, saveFetcher.data, t]);
  const saveErrored = saveFetcher.data !== undefined && "error" in saveFetcher.data;

  return (
    <section
      className="space-y-3"
      aria-label={t("replyAssist.heading")}
      data-testid="reply-assist-setting"
    >
      <h2 className="font-semibold text-fg text-section">{t("replyAssist.heading")}</h2>

      {saveErrored ? (
        <Banner variant="error" data-testid="reply-assist-save-error">
          {(saveFetcher.data as { error: string }).error}
        </Banner>
      ) : null}
      {isTransportFailed(saveFetcher.data) ? <SendFailedBanner failed={saveFetcher.data} /> : null}

      <div className="flex flex-col gap-3" data-testid="reply-assist-notice">
        <p className="m-0 text-body text-fg-muted">{t("replyAssist.what")}</p>
        <ReplyAssistNoticeBody />
        <p className="m-0 text-body text-fg-muted">{t("replyAssist.stopHere")}</p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3.5 py-3 max-[560px]:flex-col max-[560px]:items-start max-[560px]:gap-2">
        <div className="flex-1">
          <strong id={labelId} className="font-semibold text-body text-fg">
            {t("replyAssist.label")}
          </strong>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {/* The state in words beside the thumb (§5: never color or position alone). */}
          <span className="text-fg-muted text-meta" data-testid="reply-assist-state">
            {replyAssist.enabled ? t("replyAssist.on") : t("replyAssist.off")}
          </span>
          <Switch
            checked={replyAssist.enabled}
            busy={saveFetcher.state !== "idle"}
            disabled={saveFetcher.state !== "idle"}
            aria-labelledby={labelId}
            onClick={() => {
              savePendingRef.current = true;
              saveFetcher.submit(
                replyAssist.enabled
                  ? { _action: "save-reply-assist", enabled: "0" }
                  : {
                      _action: "save-reply-assist",
                      enabled: "1",
                      consent: REPLY_ASSIST_NOTICE_VERSION,
                    },
                { method: "post", action },
              );
            }}
            data-testid="reply-assist-toggle"
          />
        </div>
      </div>
    </section>
  );
}
