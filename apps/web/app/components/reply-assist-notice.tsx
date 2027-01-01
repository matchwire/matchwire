import { useTranslation } from "react-i18next";

/**
 * The notice a person reads before reply assistance sends a company's
 * messages to the model provider (ADR-0281), after its first sentence: why
 * the messages are sent, and who sees the result. The first sentence, which
 * says what is sent and to whom (`replyAssist.what`), is drawn by each caller
 * above these two, because a caller may need it as a description of its own.
 * Every surface that asks for the consent draws the same three sentences, so
 * a consent is a consent to one text wherever the person gives it.
 * `REPLY_ASSIST_NOTICE_VERSION` in `@matchwire/schema` names that text:
 * whoever changes what one of its sentences says raises it.
 */
export function ReplyAssistNoticeBody() {
  const { t } = useTranslation("connections");
  return (
    <>
      <p className="m-0 text-body text-fg-muted">{t("replyAssist.why")}</p>
      <p className="m-0 text-body text-fg-muted">{t("replyAssist.result")}</p>
    </>
  );
}
