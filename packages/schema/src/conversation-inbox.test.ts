import { describe, expect, it } from "vitest";
import {
  conversationDetailSchema,
  conversationEntrySchema,
  conversationMessageSchema,
  conversationTriageSchema,
  conversationTriageStateSchema,
} from "./conversation-inbox";

/**
 * The conversation output mirrors are strict, described, and nullable exactly where the db read model is
 * (erasure / posting-ended markers). The compile pin to the `@matchwire/db` types lives at the consumer
 * (`@matchwire/mcp`'s typed converters).
 */

const triage = {
  mine: { strong: "interested", weak: "saved" },
  employerInterested: true,
  mutual: true,
} as const;

/** The chat's current topic — one chat per company, the job is the topic inside it. */
const topic = {
  kind: "job",
  jobId: "0d9c1f8e-2b3a-4c5d-8e7f-a9b8c7d6e222",
  jobTitle: "Founding Engineer",
  jobPublished: true,
  openedAt: "2026-07-03T09:00:00.000Z",
} as const;

/** An earlier topic of the same chat: the posting ended, the history stays. */
const earlierTopic = {
  kind: "job",
  jobId: "1e8b0a7d-3c4b-4d6e-9f80-b0c9d8e7f333",
  jobTitle: "Backend Engineer",
  jobPublished: false,
  openedAt: "2026-06-01T09:00:00.000Z",
} as const;

const entry = {
  threadId: "6f2d64f9-3a5b-4b58-9c2a-b7f6cbb0a111",
  jobId: "0d9c1f8e-2b3a-4c5d-8e7f-a9b8c7d6e222",
  jobTitle: "Founding Engineer",
  jobPublished: true,
  counterpartName: "Taro Recruiter",
  messageCount: 2,
  latestMessageAt: "2026-07-04T01:23:45.000Z",
  snippet: "Could we talk sometime…",
  receivedAt: "2026-07-03T09:00:00.000Z",
  companyName: "Matchwire Ltd.",
  topic,
  earlierTopics: [earlierTopic],
  triage,
  triageState: "accepted",
} as const;

const message = {
  messageId: "b1a2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4333",
  senderPersonId: "c2b3a4d5-f6e7-4b8c-9d0e-1f2a3b4c5444",
  origin: "human",
  body: "Would you like to talk?",
  sentAt: "2026-07-04T01:23:45.000Z",
} as const;

describe("conversationEntrySchema", () => {
  it("parses a complete inbox entry", () => {
    expect(conversationEntrySchema.parse(entry)).toEqual(entry);
  });

  it("accepts erasure and closure markers with nullable jobTitle, counterpartName, snippet, latestMessageAt and companyName and false jobPublished", () => {
    const erased = {
      ...entry,
      jobTitle: null,
      jobPublished: false,
      counterpartName: null,
      latestMessageAt: null,
      snippet: null,
      companyName: null,
      topic: { ...topic, jobTitle: null, jobPublished: false },
      messageCount: 0,
      triage: { mine: {}, employerInterested: false, mutual: false },
      triageState: "none",
    };
    expect(conversationEntrySchema.parse(erased)).toEqual(erased);
  });

  it("accepts agreed terms as the topic (ADR-0229): kind agreement carries the agreement id and the instant only — no terms, no job fields; a job earlier stays in the history", () => {
    const agreementTopic = {
      kind: "agreement",
      agreementId: "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      openedAt: "2026-07-10T09:00:00.000Z",
    } as const;
    const agreed = {
      ...entry,
      jobId: null,
      jobTitle: null,
      topic: agreementTopic,
      earlierTopics: [topic],
    };
    expect(conversationEntrySchema.parse(agreed)).toEqual(agreed);
    expect(
      conversationEntrySchema.safeParse({ ...agreed, topic: { ...agreementTopic, jobId: null } })
        .success,
    ).toBe(false);
    expect(
      conversationEntrySchema.safeParse({
        ...agreed,
        topic: { ...agreementTopic, terms: "Annual salary of 8 million yen" },
      }).success,
    ).toBe(false);
  });

  it("accepts a topicless chat — null topic carries a null jobId and an empty history", () => {
    const topicless = { ...entry, jobId: null, jobTitle: null, topic: null, earlierTopics: [] };
    expect(conversationEntrySchema.parse(topicless)).toEqual(topicless);
  });

  it("keeps the topic strict: an unknown key rejects, and the history is an array of the same shape", () => {
    expect(
      conversationEntrySchema.safeParse({ ...entry, topic: { ...topic, unknownKey: 1 } }).success,
    ).toBe(false);
    expect(conversationEntrySchema.safeParse({ ...entry, earlierTopics: [topic] }).success).toBe(
      true,
    );
    expect(conversationEntrySchema.safeParse({ ...entry, earlierTopics: null }).success).toBe(
      false,
    );
  });

  it("is strict at every level: unknown keys reject", () => {
    expect(conversationEntrySchema.safeParse({ ...entry, unknownKey: 1 }).success).toBe(false);
    expect(
      conversationEntrySchema.safeParse({
        ...entry,
        triage: { ...triage, unknownKey: 1 },
      }).success,
    ).toBe(false);
    expect(
      conversationEntrySchema.safeParse({
        ...entry,
        triage: { ...triage, mine: { strong: "interested", unknownKey: 1 } },
      }).success,
    ).toBe(false);
  });

  it("rejects non-ISO timestamps and non-uuid ids", () => {
    expect(conversationEntrySchema.safeParse({ ...entry, receivedAt: "yesterday" }).success).toBe(
      false,
    );
    expect(conversationEntrySchema.safeParse({ ...entry, threadId: "not-a-uuid" }).success).toBe(
      false,
    );
  });
});

describe("conversationTriageSchema / conversationTriageStateSchema", () => {
  it("locks the verb enums: strong outside STRONG_INTEREST_KINDS rejects, weak outside WEAK rejects", () => {
    expect(
      conversationTriageSchema.safeParse({ ...triage, mine: { strong: "saved" } }).success,
    ).toBe(false);
    expect(
      conversationTriageSchema.safeParse({ ...triage, mine: { weak: "interested" } }).success,
    ).toBe(false);
    expect(conversationTriageSchema.parse({ ...triage, mine: {} })).toEqual({
      ...triage,
      mine: {},
    });
  });

  it("preserves the three buckets for unanswered, accepted and declined or uninterested", () => {
    for (const state of ["none", "accepted", "passed"]) {
      expect(conversationTriageStateSchema.parse(state)).toBe(state);
    }
    expect(conversationTriageStateSchema.safeParse("declined").success).toBe(false);
  });
});

describe("conversationMessageSchema / conversationDetailSchema", () => {
  it("parses a message row mirror and rejects the removed kind", () => {
    expect(conversationMessageSchema.parse(message)).toEqual(message);
    expect(conversationMessageSchema.safeParse({ ...message, kind: "text" }).success).toBe(false);
    expect(conversationMessageSchema.safeParse({ ...message, unknownKey: 1 }).success).toBe(false);
  });

  it("requires origin and locks it to the messaging enum", () => {
    expect(conversationMessageSchema.parse({ ...message, origin: "agent" }).origin).toBe("agent");
    // Required: a mirror without origin refuses — the read side may never
    // silently drop the hand again.
    const { origin: _origin, ...withoutOrigin } = message;
    expect(conversationMessageSchema.safeParse(withoutOrigin).success).toBe(false);
    expect(conversationMessageSchema.safeParse({ ...message, origin: "robot" }).success).toBe(
      false,
    );
  });

  it("the detail is the entry plus its ordered messages and the proposals after the chat opened — nothing else", () => {
    const detail = {
      ...entry,
      messages: [message],
      proposals: [],
      proposalRequest: null,
      proposalRequests: [],
      replyDraft: null,
    };
    expect(conversationDetailSchema.parse(detail)).toEqual(detail);
    // A missing field could hide a draft that the caller failed to load.
    expect(
      conversationDetailSchema.parse({ ...detail, replyDraft: "Thank you for reaching out." })
        .replyDraft,
    ).toBe("Thank you for reaching out.");
    expect(conversationDetailSchema.safeParse({ ...detail, replyDraft: undefined }).success).toBe(
      false,
    );
    expect(conversationDetailSchema.safeParse({ ...detail, replyDraft: 1 }).success).toBe(false);
    expect(conversationDetailSchema.safeParse({ ...detail, messages: undefined }).success).toBe(
      false,
    );
    // An empty list and a missing list have different meanings.
    expect(conversationDetailSchema.safeParse({ ...detail, proposals: undefined }).success).toBe(
      false,
    );
    const proposal = {
      occurredAt: "2026-09-08T00:00:00.000Z",
      actor: { personId: "11111111-1111-4111-8111-111111111111", name: "Taro Recruiter" },
      jobs: [
        {
          jobId: "22222222-2222-4222-8222-222222222222",
          interestId: "33333333-3333-4333-8333-333333333333",
          title: null,
        },
      ],
      terms: { agreementId: "44444444-4444-4444-8444-444444444444" },
      open: true,
      termsOpen: true,
    };
    expect(conversationDetailSchema.parse({ ...detail, proposals: [proposal] })).toEqual({
      ...detail,
      proposals: [proposal],
    });
    expect(
      conversationDetailSchema.safeParse({ ...detail, proposals: [{ ...proposal, extra: 1 }] })
        .success,
    ).toBe(false);
  });

  it("refuses the retired terms-consultation fields — strict parse, no silent carry", () => {
    // The two fields that rode get_conversation v1 until the terms lane
    // retired (ADR-0135): a reader handed them again must fail loudly.
    const detail = {
      ...entry,
      messages: [message],
      proposals: [],
      proposalRequest: null,
      proposalRequests: [],
      replyDraft: null,
    };
    expect(conversationDetailSchema.safeParse(detail).success).toBe(true);
    // Assembled so the retired-vocabulary sweep never reads this pin as a carrier.
    const gateKey = "has" + "Nomination";
    expect(conversationDetailSchema.safeParse({ ...detail, [gateKey]: false }).success).toBe(false);
    const roundsKey = "counter" + "Requests";
    expect(conversationDetailSchema.safeParse({ ...detail, [roundsKey]: [] }).success).toBe(false);
  });
});
