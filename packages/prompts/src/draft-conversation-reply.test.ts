import { describe, expect, it } from "vitest";
import {
  type DraftConversationReplyPromptVars,
  draftConversationReplyPrompt,
  renderConversationReplyWindow,
} from "./draft-conversation-reply";

const vars: DraftConversationReplyPromptVars = {
  messages: [
    { speaker: "company", body: "Hello. Could you describe your experience?" },
    { speaker: "person", body: "I ran payment systems for five years." },
    { speaker: "company", body: "Thank you. Do you use English?" },
  ],
  orgName: "Example Inc.",
  topic: { kind: "job", jobTitle: "Backend engineer" },
  profileSummary: "Five years in payments. TypeScript/Go.",
  locale: "ja",
};

describe("draftConversationReplyPrompt", () => {
  it("weaves in the speaker-labelled window oldest first, the company, the topic, the profile and the locale", () => {
    const prompt = draftConversationReplyPrompt(vars);
    expect(prompt).toContain(
      [
        "<<<",
        "[Company]\nHello. Could you describe your experience?",
        "",
        "[Seeker]\nI ran payment systems for five years.",
        "",
        "[Company]\nThank you. Do you use English?",
        ">>>",
      ].join("\n"),
    );
    expect(prompt).toContain("- Company: Example Inc.");
    expect(prompt).toContain('- Current topic: the job "Backend engineer"');
    expect(prompt).toContain(
      "The seeker's profile summary:\nFive years in payments. TypeScript/Go.",
    );
    expect(prompt).toContain('the language of locale "ja"');
  });

  it("an agreed-terms topic names the terms and writes NO job-title line; a topicless chat writes no topic line", () => {
    const agreement = draftConversationReplyPrompt({ ...vars, topic: { kind: "agreement" } });
    expect(agreement).toContain(
      "- Current topic: the terms the two sides agreed on — not a job posting",
    );
    expect(agreement).not.toContain('the job "');
    const topicless = draftConversationReplyPrompt({ ...vars, topic: null });
    expect(topicless).not.toContain("Current topic");
    expect(topicless).toContain("- Company: Example Inc.\n\nThe recent messages");
  });
});

describe("renderConversationReplyWindow", () => {
  it("labels each side and keeps the given order", () => {
    expect(
      renderConversationReplyWindow([
        { speaker: "person", body: "a" },
        { speaker: "company", body: "b" },
      ]),
    ).toBe("[Seeker]\na\n\n[Company]\nb");
  });
});
