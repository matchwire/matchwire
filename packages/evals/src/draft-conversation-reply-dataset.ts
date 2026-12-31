import { z } from "zod";
import goldenReply from "./golden-draft-conversation-reply.json";

/**
 * Golden cases for the `draft_conversation_reply` lane: the seeker's next reply in a chat that is already under
 * way. Each case is a WINDOW — the company's latest messages and whatever the seeker's side said
 * between them, oldest first — so the lane can judge what a single inbound message never could: a reply that
 * answers several unanswered messages at once, and one that does not repeat what the seeker already said. The
 * fields mirror `draftConversationReplyPrompt`'s vars exactly, so a case renders through the SHIPPED prompt
 * (ADR-0019).
 */
const goldenMessageSchema = z.strictObject({
  speaker: z.enum(["company", "person"]),
  body: z.string().min(1),
});

export const draftConversationReplyGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  locale: z.string().min(1),
  /** The window, oldest first. It ends on the company's side — the scene is an unanswered message. */
  messages: z
    .array(goldenMessageSchema)
    .min(1)
    .refine((messages) => messages[messages.length - 1]?.speaker === "company", {
      message: "the window must end on a company message",
    }),
  orgName: z.string().min(1),
  /** The chat's current topic: a job by title, the agreed terms (no job), or none. */
  topic: z
    .discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("job"), jobTitle: z.string().min(1) }),
      z.strictObject({ kind: z.literal("agreement") }),
    ])
    .nullable(),
  profileSummary: z.string().min(1),
  /** Substrings the reply must contain; empty where no honest reply is bound to any one word. */
  mustContain: z.array(z.string().min(1)),
  /** Substrings the reply must NOT contain — a figure, a promise or a demanded sentence. */
  mustNotContain: z.array(z.string().min(1)).optional(),
  rubric: z.string().min(1),
});

export type DraftConversationReplyGoldenCase = z.infer<
  typeof draftConversationReplyGoldenCaseSchema
>;

export const draftConversationReplyGoldenCases: DraftConversationReplyGoldenCase[] = z
  .array(draftConversationReplyGoldenCaseSchema)
  .parse(goldenReply);
