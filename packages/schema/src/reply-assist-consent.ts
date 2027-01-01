import { z } from "zod";
import type { SupportedLocale } from "./locale";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Reply assistance is what matchwire prepares for a person from a company's
 * messages in a chat: a draft of the person's reply, and which of those
 * messages ask for a profile section that is empty. Both send the messages to
 * the model provider, so neither runs until the person has been told what is
 * sent, to whom and why, and has consented (ADR-0281). A screen shows the
 * notice itself. A connected AI is handed it to tell the person.
 *
 * The version names the notice that the person was told. It is an opaque
 * identifier compared by equality only. Raise it whenever what is sent, the
 * provider or the purpose changes: a consent given to an earlier notice then
 * stops counting, and the person is asked again.
 */
export const REPLY_ASSIST_NOTICE_VERSION = "1";

/** The notice version as a consenting request carries it. */
export const replyAssistNoticeVersionSchema = z.string().min(1).max(STRING_SHORT_MAX_LENGTH);

/** The three sentences of the notice: what is sent and to whom, why, and who sees the result. */
export type ReplyAssistNotice = Readonly<{ what: string; why: string; result: string }>;

/**
 * The notice in force, in each language of the product. The screens draw it
 * from their catalog (`connections:replyAssist`), which a test holds equal to
 * this text, and the MCP tools return it, so a consent given on a screen or
 * through the person's connected AI is a consent to one text. Whoever changes
 * what a sentence says raises {@link REPLY_ASSIST_NOTICE_VERSION}.
 */
export const REPLY_ASSIST_NOTICE: Readonly<Record<SupportedLocale, ReplyAssistNotice>> = {
  en: {
    what: "To prepare drafts, matchwire sends Anthropic, the provider of the AI model, the recent messages the company sent you in that chat, your replies between them, the company's name, the title of the job under discussion and a summary of your profile. The summary leaves out your name, your contact details and your desired conditions.",
    why: "They are sent to draft your reply and to find the profile items the company asked you about. Anthropic does not use what it receives to train AI models.",
    result: "Only you see the drafts and the items found. matchwire never sends a reply.",
  },
  ja: {
    what: "用意するとき、matchwireは、そのチャットで企業から届いた直近のメッセージ、その間の自分の返信、企業名、話題の求人名、プロフィールの要約を、AIモデルを提供するAnthropicへ送ります。プロフィールの要約に、氏名、連絡先、希望条件は含めません。",
    why: "送る目的は、返信の下書きを作ることと、企業から尋ねられたプロフィールの項目を見つけることです。Anthropicは、受け取った内容をAIモデルの学習に使いません。",
    result:
      "下書きと見つけた項目は、自分にだけ表示されます。matchwireが返信を送ることはありません。",
  },
  "zh-Hans": {
    what: "准备草稿时，matchwire会把公司在该聊天中最近发来的消息、其间你的回复、公司名称、所谈职位的名称和你的个人资料摘要发送给提供AI模型的Anthropic。个人资料摘要不包含姓名、联系方式和期望条件。",
    why: "发送的目的是生成回复草稿，并找出公司询问的个人资料项目。Anthropic不会把收到的内容用于训练AI模型。",
    result: "草稿和找到的项目只向你显示。matchwire不会代你发送回复。",
  },
  "zh-Hant": {
    what: "準備草稿時，matchwire會把公司在該聊天中最近傳來的訊息、其間您的回覆、公司名稱、所談職缺的名稱和您的個人資料摘要傳送給提供AI模型的Anthropic。個人資料摘要不包含姓名、聯絡方式和期望條件。",
    why: "傳送的目的是產生回覆草稿，並找出公司詢問的個人資料項目。Anthropic不會把收到的內容用於訓練AI模型。",
    result: "草稿和找到的項目只向您顯示。matchwire不會代您傳送回覆。",
  },
};
