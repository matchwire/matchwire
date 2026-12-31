import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ASKED_PROFILE_FACT_SECTION_PHRASES } from "@matchwire/prompts";
import { UNANSWERED_QUESTION_SECTION_IDS } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import {
  ASKED_PROFILE_FACT_MESSAGE_MAX_LENGTH,
  buildDetectAskedProfileFactsInput,
  DETECT_ASKED_PROFILE_FACTS_MAX_MESSAGES,
  type DetectAskedProfileFactsInput,
  detectAskedProfileFacts,
} from "./detect-asked-profile-facts";

const FIRST_ID = "0b54f38a-1f27-4b13-9c04-3e6a1d1f2a01";
const SECOND_ID = "0b54f38a-1f27-4b13-9c04-3e6a1d1f2a02";

const input = (): DetectAskedProfileFactsInput =>
  buildDetectAskedProfileFactsInput({
    messages: [
      { id: FIRST_ID, body: "May I ask your salary expectations?" },
      { id: SECOND_ID, body: "What languages do you speak?" },
    ],
    sections: ["desiredSalary", "languages"],
  });

describe("buildDetectAskedProfileFactsInput", () => {
  it("names the messages msg-a, msg-b, … in order and keeps each message's id beside its ref", () => {
    expect(input().messages.map((message) => [message.ref, message.messageId])).toEqual([
      ["msg-a", FIRST_ID],
      ["msg-b", SECOND_ID],
    ]);
  });

  it("cuts each body at the per-message cap and keeps only the last messages the alphabet can name", () => {
    const built = buildDetectAskedProfileFactsInput({
      messages: Array.from({ length: DETECT_ASKED_PROFILE_FACTS_MAX_MESSAGES + 2 }, (_, index) => ({
        id: `id-${index}`,
        body: "€".repeat(ASKED_PROFILE_FACT_MESSAGE_MAX_LENGTH + 10),
      })),
      sections: ["work"],
    });
    expect(built.messages).toHaveLength(DETECT_ASKED_PROFILE_FACTS_MAX_MESSAGES);
    expect(built.messages[0]).toMatchObject({ ref: "msg-a", messageId: "id-2" });
    expect(built.messages.at(-1)).toMatchObject({ ref: "msg-z", messageId: "id-27" });
    for (const message of built.messages) {
      expect(message.body).toHaveLength(ASKED_PROFILE_FACT_MESSAGE_MAX_LENGTH);
    }
  });
});

describe("detectAskedProfileFacts — the seating (AC8)", () => {
  it("returns the pairs the model named, as message ids", async () => {
    const detected = await detectAskedProfileFacts(input(), {
      detect: async () => ({
        asked: [
          { messageRef: "msg-a", sectionId: "desiredSalary" },
          { messageRef: "msg-b", sectionId: "languages" },
        ],
      }),
    });
    expect(detected).toEqual([
      { messageId: FIRST_ID, sectionId: "desiredSalary" },
      { messageId: SECOND_ID, sectionId: "languages" },
    ]);
  });

  it("drops a ref that was not supplied, a section that was not supplied, and a section outside the vocabulary — keeping the good pair beside them", async () => {
    const detected = await detectAskedProfileFacts(input(), {
      detect: async () => ({
        asked: [
          { messageRef: "msg-c", sectionId: "desiredSalary" },
          { messageRef: FIRST_ID, sectionId: "desiredSalary" },
          { messageRef: "msg-a", sectionId: "skills" },
          { messageRef: "msg-a", sectionId: "projects" },
          { messageRef: "msg-b", sectionId: "languages" },
        ],
      }),
    });
    expect(detected).toEqual([{ messageId: SECOND_ID, sectionId: "languages" }]);
  });

  it("hands the model the refs, the bodies and the empty sections — and is handed nothing else", async () => {
    const detect = vi.fn(async () => ({ asked: [] }));
    await detectAskedProfileFacts(input(), { detect });
    expect(detect).toHaveBeenCalledTimes(1);
    expect(detect).toHaveBeenCalledWith(input());
    expect(Object.keys(input()).sort()).toEqual(["messages", "sections"]);
  });

  it("calls no model when there is no message, or no empty section", async () => {
    const detect = vi.fn(async () => ({ asked: [] }));
    expect(await detectAskedProfileFacts({ ...input(), messages: [] }, { detect })).toEqual([]);
    expect(await detectAskedProfileFacts({ ...input(), sections: [] }, { detect })).toEqual([]);
    expect(detect).not.toHaveBeenCalled();
  });

  it("a failure, a timeout and a malformed answer are all an empty result — nothing throws", async () => {
    const failures: Array<() => Promise<never>> = [
      async () => {
        throw new Error("provider down");
      },
      async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ];
    for (const detect of failures) {
      expect(await detectAskedProfileFacts(input(), { detect })).toEqual([]);
    }
    const malformed: unknown[] = [
      null,
      "msg-a desiredSalary",
      {},
      { asked: "msg-a" },
      { asked: [{ messageRef: "msg-a" }] },
      { asked: [{ messageRef: 1, sectionId: "desiredSalary" }] },
    ];
    for (const answer of malformed) {
      expect(
        // biome-ignore lint/suspicious/noExplicitAny: a shape the type forbids, as a model could return it
        await detectAskedProfileFacts(input(), { detect: async () => answer as any }),
      ).toEqual([]);
    }
  });
});

describe("the seam's structural boundaries", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, "detect-asked-profile-facts.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

  it("stays on the fast role and DB-free", () => {
    expect(source).toMatch(/modelFor\("fast"\)/);
    expect(source).not.toMatch(/modelFor\("(chat|reasoning)"\)/);
    expect(source).not.toMatch(/@matchwire\/db/);
  });

  it("the prompt describes exactly the askable-section vocabulary", () => {
    expect(Object.keys(ASKED_PROFILE_FACT_SECTION_PHRASES)).toEqual([
      ...UNANSWERED_QUESTION_SECTION_IDS,
    ]);
  });
});
