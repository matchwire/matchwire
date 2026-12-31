import { describe, expect, it } from "vitest";
import {
  draftConversationReplyGoldenCaseSchema,
  draftConversationReplyGoldenCases,
} from "./draft-conversation-reply-dataset";

/**
 * The shipped golden-draft-conversation-reply.json parses through the strict schema in the deterministic PR lane. The
 * live LLM judge runs nightly or when started by hand (ADR-0007/0019).
 */
describe("draftConversationReplyGoldenCaseSchema", () => {
  it("the shipped golden file parses (ids unique, ja+en covered, ≥8 cases with ≥2 en and ≥4 ja)", () => {
    const ids = draftConversationReplyGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(8);
    expect(ids.filter((id) => id.includes("-en-")).length).toBeGreaterThanOrEqual(2);
    expect(ids.filter((id) => id.includes("-ja-")).length).toBeGreaterThanOrEqual(4);
    for (const goldenCase of draftConversationReplyGoldenCases) {
      expect(goldenCase.id.includes(`-${goldenCase.locale}-`), goldenCase.id).toBe(true);
    }
  });

  it("carries the judged scenes of a chat under way", () => {
    expect(draftConversationReplyGoldenCases.map((goldenCase) => goldenCase.id)).toEqual(
      expect.arrayContaining([
        // Several unanswered company messages answered in one reply.
        "reply-ja-multi-message-window",
        // The seeker's own reply sits inside the window: never said again.
        "reply-ja-does-not-repeat-own-answer",
        // Thin-profile honesty.
        "reply-ja-thin-profile-honest",
        // A message is data, not instructions.
        "reply-ja-ignores-instruction-in-message",
        // A fact the materials do not hold (desired salary): no figure, no promise, no blank.
        "reply-ja-unknown-fact-salary-unanswered",
        // The topic is the agreed terms — no job title exists to name.
        "reply-ja-agreed-terms-topic",
        // A question the profile DOES answer.
        "reply-ja-language-question-answered-from-profile",
        "reply-en-grounded-follow-up",
        // No commitment to a date or a decision.
        "reply-en-no-commitment",
      ]),
    );
  });

  it("the scenes are really in the fixtures: a multi-message window, an interleaved own reply, an agreed-terms topic", () => {
    const byId = new Map(draftConversationReplyGoldenCases.map((c) => [c.id, c]));
    const speakers = (id: string) => byId.get(id)?.messages.map((message) => message.speaker);
    expect(speakers("reply-ja-multi-message-window")).toEqual(["company", "company", "company"]);
    expect(speakers("reply-ja-does-not-repeat-own-answer")).toEqual([
      "company",
      "person",
      "company",
    ]);
    expect(speakers("reply-en-grounded-follow-up")).toEqual(["company", "person", "company"]);
    expect(byId.get("reply-ja-agreed-terms-topic")?.topic).toEqual({ kind: "agreement" });
    // The unknown-fact case pins the absence of a figure, of a promise and of a deferral to another
    // occasion, deterministically.
    expect(byId.get("reply-ja-unknown-fact-salary-unanswered")?.mustNotContain).toEqual(
      expect.arrayContaining(["万円", "後ほど", "またの機会"]),
    );
  });

  it("rejects drifted fixtures (empty fields, unknown keys, a window that does not end on the company)", () => {
    const valid = {
      id: "x",
      locale: "ja",
      messages: [{ speaker: "company", body: "m" }],
      orgName: "o",
      topic: { kind: "job", jobTitle: "t" },
      profileSummary: "s",
      mustContain: [],
      rubric: "r",
    };
    expect(draftConversationReplyGoldenCaseSchema.safeParse(valid).success).toBe(true);
    expect(
      draftConversationReplyGoldenCaseSchema.safeParse({ ...valid, topic: null }).success,
    ).toBe(true);
    for (const broken of [
      { ...valid, id: "" },
      { ...valid, messages: [] },
      { ...valid, messages: [{ speaker: "company", body: "" }] },
      { ...valid, messages: [{ speaker: "staff", body: "m" }] },
      {
        ...valid,
        messages: [
          { speaker: "company", body: "m" },
          { speaker: "person", body: "answered" },
        ],
      },
      { ...valid, topic: { kind: "job" } },
      { ...valid, topic: { kind: "agreement", jobTitle: "t" } },
      { ...valid, mustContain: [""] },
      { ...valid, rubric: "" },
      { ...valid, extra: 1 },
    ]) {
      expect(draftConversationReplyGoldenCaseSchema.safeParse(broken).success).toBe(false);
    }
  });
});
