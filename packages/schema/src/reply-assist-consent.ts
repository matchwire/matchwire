import { z } from "zod";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Reply assistance is what matchwire prepares for a person from a company's
 * messages in a chat: a draft of the person's reply, and which of those
 * messages ask for a profile section that is empty. Both send the messages to
 * the model provider, so neither starts by itself until the person has
 * consented to a notice that says what is sent, to whom and why (ADR-0281).
 *
 * The version names the notice that the person read. It is an opaque
 * identifier compared by equality only. Raise it whenever what is sent, the
 * provider or the purpose changes: a consent given to an earlier notice then
 * stops counting, and the person is asked again.
 */
export const REPLY_ASSIST_NOTICE_VERSION = "1";

/** The notice version as a consenting request carries it. */
export const replyAssistNoticeVersionSchema = z.string().min(1).max(STRING_SHORT_MAX_LENGTH);
