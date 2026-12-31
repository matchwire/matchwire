import { describe, expect, it, vi } from "vitest";
import {
  buildDraftConversationReplyInput,
  DRAFT_CONVERSATION_REPLY_MAX_LENGTH,
  type DraftConversationReplyInput,
  draftConversationReplyText,
  CONVERSATION_MESSAGE_MAX_LENGTH,
} from "./draft-conversation-reply";

const input: DraftConversationReplyInput = {
  messages: [
    { speaker: "company", body: "Could you describe your experience?" },
    { speaker: "person", body: "I ran payment systems for five years." },
    { speaker: "company", body: "Do you use English?" },
  ],
  orgName: "Example Inc.",
  topic: { kind: "job", jobTitle: "Backend engineer" },
  profileSummary: "Five years in payments.",
  locale: "ja",
};

describe("draftConversationReplyText", () => {
  it("returns the generated text trimmed — the exact string the seat will show", async () => {
    const generate = vi.fn().mockResolvedValue("  Thank you for reaching out.\n\n");
    await expect(draftConversationReplyText(input, { generate })).resolves.toBe(
      "Thank you for reaching out.",
    );
    expect(generate).toHaveBeenCalledWith(input);
  });

  it("LLM error → null (the no-draft degrade, never a throw)", async () => {
    const generate = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(draftConversationReplyText(input, { generate })).resolves.toBeNull();
  });

  it("timeout (AbortError band) → null", async () => {
    const generate = vi
      .fn()
      .mockRejectedValue(new DOMException("The operation was aborted.", "TimeoutError"));
    await expect(draftConversationReplyText(input, { generate })).resolves.toBeNull();
  });

  it("empty / whitespace-only output → null", async () => {
    const generate = vi.fn().mockResolvedValue("   \n ");
    await expect(draftConversationReplyText(input, { generate })).resolves.toBeNull();
  });

  it("an over-limit runaway → null, and the exact limit still passes through", async () => {
    const over = vi.fn().mockResolvedValue("a".repeat(DRAFT_CONVERSATION_REPLY_MAX_LENGTH + 1));
    await expect(draftConversationReplyText(input, { generate: over })).resolves.toBeNull();
    const exact = vi.fn().mockResolvedValue("₹".repeat(DRAFT_CONVERSATION_REPLY_MAX_LENGTH));
    await expect(draftConversationReplyText(input, { generate: exact })).resolves.toHaveLength(
      DRAFT_CONVERSATION_REPLY_MAX_LENGTH,
    );
  });
});

describe("buildDraftConversationReplyInput", () => {
  const source = {
    messages: [
      { speaker: "company" as const, body: "€".repeat(CONVERSATION_MESSAGE_MAX_LENGTH + 500) },
      { speaker: "person" as const, body: "b".repeat(CONVERSATION_MESSAGE_MAX_LENGTH + 1) },
      { speaker: "company" as const, body: "Done" },
    ],
    orgName: "o",
    topic: { kind: "job" as const, jobTitle: "t" },
    profileSummary: "s",
    locale: "en",
  };

  it("bounds every message of the window whatever the chat holds, keeping order and speakers", () => {
    const built = buildDraftConversationReplyInput(source);
    expect(built.messages.map((message) => [message.speaker, message.body.length])).toEqual([
      ["company", CONVERSATION_MESSAGE_MAX_LENGTH],
      ["person", CONVERSATION_MESSAGE_MAX_LENGTH],
      ["company", 4],
    ]);
  });

  it("carries a job topic by title, the agreed terms as they are, and reads a gone job as no topic", () => {
    expect(buildDraftConversationReplyInput(source).topic).toEqual({ kind: "job", jobTitle: "t" });
    expect(
      buildDraftConversationReplyInput({ ...source, topic: { kind: "agreement" } }).topic,
    ).toEqual({ kind: "agreement" });
    expect(
      buildDraftConversationReplyInput({ ...source, topic: { kind: "job", jobTitle: null } }).topic,
    ).toBeNull();
    expect(buildDraftConversationReplyInput({ ...source, topic: null }).topic).toBeNull();
  });
});
