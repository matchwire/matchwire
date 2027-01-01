import { describe, expect, it } from "vitest";
import {
  ASK_KIND_RESPONSES,
  ASK_KINDS,
  ASK_RESPONSES,
  declinePatternDraftText,
  interviewDraftText,
  EMPLOYER_ASK_RULE_KIND,
  EMPLOYER_ASK_RULE_KEYS,
  employerAskEntrySchema,
  employerAskResponseInputSchema,
  employerAsksSchema,
} from "./asks";

/**
 * Contract tests for the closed kind/response vocabularies, the mandatory source/input/jobId (an entry without
 * a source or an input path does not parse), the rule↔kind coherence, and the response-vocabulary
 * coherence `respondToAsk` parses against.
 */

const JOB_ID = "6d1a2c3e-4f5b-4a6c-8d7e-9f0a1b2c3d4e";
const THREAD_ID = "7e2b3d4f-5a6c-4b7d-9e8f-0a1b2c3d4e5f";

it("writes the interview date in the staff member's zone and names UTC when unset", () => {
  const start = new Date("2026-04-01T23:30:00Z");
  expect(interviewDraftText(start, "en", null)).toContain("April 1, 2026 at 23:30 UTC");
  expect(interviewDraftText(start, "ja", "Asia/Tokyo")).toContain(
    "面接は2026年4月2日 08:30 Asia/Tokyo",
  );
  expect(interviewDraftText(start, "zh-Hans", "Asia/Tokyo")).toContain(
    "面试时间已定为2026年4月2日 08:30 Asia/Tokyo",
  );
  expect(interviewDraftText(start, "zh-Hant", "Asia/Tokyo")).toContain(
    "面試時間已訂於2026年4月2日 08:30 Asia/Tokyo",
  );
});

const factEntry = {
  rule: "tell_unwritten",
  kind: "fact",
  jobId: JOB_ID,
  source: { type: "event", kind: "replied", occurredAt: new Date("2026-07-01T00:00:00Z") },
  input: { kind: "tell", jobId: JOB_ID },
  refKey: "",
} as const;

describe("vocabularies", () => {
  it("kinds and responses are the closed spec sets", () => {
    expect(ASK_KINDS).toEqual(["fact", "rework"]);
    expect(ASK_RESPONSES).toEqual(["have", "none", "later", "viewed"]);
    expect(ASK_KIND_RESPONSES).toEqual({ fact: ["have", "none", "later"], rework: ["viewed"] });
  });

  it("the rule set is closed and every rule has a kind", () => {
    expect(EMPLOYER_ASK_RULE_KEYS).toEqual([
      "tell_unwritten",
      "interview_criteria_gap",
      "reply_rate_talking_points",
      "interview_rate_slots",
      "agent_draft",
      "decline_pattern_tell",
    ]);
    expect(EMPLOYER_ASK_RULE_KIND.agent_draft).toBe("rework");
    expect(EMPLOYER_ASK_RULE_KIND.decline_pattern_tell).toBe("rework");
  });
});

describe("aggregate records source type", () => {
  const recordsEntry = {
    rule: "decline_pattern_tell",
    kind: "rework",
    jobId: JOB_ID,
    source: {
      type: "records",
      aspect: "Can you join the on-call rotation?",
      answer: "Seems difficult",
      count: 3,
      from: new Date("2026-06-20T00:00:00Z"),
      to: new Date("2026-07-02T00:00:00Z"),
    },
    input: { kind: "tell", jobId: JOB_ID },
    refKey: JSON.stringify(["Can you join the on-call rotation?", "Seems difficult"]),
  } as const;

  it("parses a records-sourced rework entry carrying count/aspect/answer (AC3)", () => {
    expect(employerAskEntrySchema.parse(recordsEntry)).toEqual(recordsEntry);
  });

  it("rejects a records source without its aggregate count", () => {
    for (const dropped of ["count", "aspect", "answer", "from", "to"] as const) {
      const { [dropped]: _d, ...source } = recordsEntry.source;
      expect(employerAskEntrySchema.safeParse({ ...recordsEntry, source }).success).toBe(false);
    }
    expect(
      employerAskEntrySchema.safeParse({
        ...recordsEntry,
        source: { ...recordsEntry.source, count: 0 },
      }).success,
    ).toBe(false);
  });

  it("keeps the original Japanese draft for callers without a locale", () => {
    expect(
      declinePatternDraftText({
        aspect: "Can you join the on-call rotation?",
        answer: "Seems difficult",
      }),
    ).toBe(
      "「Can you join the on-call rotation?」への面談の評価が「Seems difficult」の場合は見送り",
    );
  });

  it("keeps the recorded aspect and answer verbatim in each language", () => {
    const source = { aspect: "On-call", answer: "No" };
    expect(declinePatternDraftText(source, "en")).toBe(
      "Decline if the interview rating for “On-call” is “No”.",
    );
    expect(declinePatternDraftText(source, "ja")).toBe(declinePatternDraftText(source));
    expect(declinePatternDraftText(source, "zh-Hans")).toBe(
      "如果面试中“On-call”的评价为“No”，则不再考虑。",
    );
    expect(declinePatternDraftText(source, "zh-Hant")).toBe(
      "若面試中「On-call」的評價為「No」，則婉拒。",
    );
  });
});

describe("employerAskEntrySchema", () => {
  it("parses a fact entry with an event source and a tell input", () => {
    expect(employerAskEntrySchema.parse(factEntry)).toEqual(factEntry);
  });

  it("parses a flow-sourced entry and a rework thread entry", () => {
    expect(
      employerAskEntrySchema.parse({
        rule: "interview_rate_slots",
        kind: "fact",
        jobId: JOB_ID,
        source: { type: "flow", from: "applied", to: "interviewing", ratePct: 33 },
        input: { kind: "pipeline", jobId: JOB_ID },
        refKey: "",
      }).source,
    ).toMatchObject({ type: "flow", ratePct: 33 });
    expect(
      employerAskEntrySchema.parse({
        rule: "agent_draft",
        kind: "rework",
        jobId: JOB_ID,
        source: { type: "event", kind: "replied", occurredAt: new Date() },
        input: { kind: "thread", threadId: THREAD_ID },
        refKey: "draft:abc",
      }).input,
    ).toEqual({ kind: "thread", threadId: THREAD_ID });
  });

  it("rejects an entry missing source, input, or jobId so an ask always has provenance and a destination", () => {
    const { source: _s, ...noSource } = factEntry;
    const { input: _i, ...noInput } = factEntry;
    const { jobId: _j, ...noJob } = factEntry;
    expect(employerAskEntrySchema.safeParse(noSource).success).toBe(false);
    expect(employerAskEntrySchema.safeParse(noInput).success).toBe(false);
    expect(employerAskEntrySchema.safeParse(noJob).success).toBe(false);
  });

  it("rejects a kind that contradicts the rule's catalog kind", () => {
    expect(employerAskEntrySchema.safeParse({ ...factEntry, kind: "rework" }).success).toBe(false);
  });

  it("rejects an unknown rule and a fabricated source shape", () => {
    expect(employerAskEntrySchema.safeParse({ ...factEntry, rule: "unknown_rule" }).success).toBe(
      false,
    );
    expect(
      employerAskEntrySchema.safeParse({
        ...factEntry,
        source: { type: "hunch", note: "Somehow" },
      }).success,
    ).toBe(false);
  });

  it("employerAsksSchema wraps entries and rejects loose items", () => {
    expect(employerAsksSchema.parse({ items: [factEntry] }).items).toHaveLength(1);
    expect(employerAsksSchema.safeParse({ items: [{ rule: "tell_unwritten" }] }).success).toBe(
      false,
    );
  });
});

describe("employerAskResponseInputSchema", () => {
  it("accepts kind-coherent responses and defaults refKey to ''", () => {
    expect(
      employerAskResponseInputSchema.parse({ rule: "tell_unwritten", response: "have" }),
    ).toEqual({ rule: "tell_unwritten", refKey: "", response: "have" });
    expect(
      employerAskResponseInputSchema.parse({
        rule: "agent_draft",
        refKey: "draft:abc",
        response: "viewed",
      }).response,
    ).toBe("viewed");
  });

  it("rejects kind-incoherent responses (viewed on fact, have/none/later on rework)", () => {
    expect(
      employerAskResponseInputSchema.safeParse({ rule: "tell_unwritten", response: "viewed" })
        .success,
    ).toBe(false);
    for (const response of ["have", "none", "later"]) {
      expect(
        employerAskResponseInputSchema.safeParse({ rule: "agent_draft", response }).success,
      ).toBe(false);
    }
  });

  it("rejects unknown rules and unknown responses", () => {
    expect(
      employerAskResponseInputSchema.safeParse({ rule: "reply_faster", response: "have" }).success,
    ).toBe(false);
    expect(
      employerAskResponseInputSchema.safeParse({ rule: "tell_unwritten", response: "maybe" })
        .success,
    ).toBe(false);
  });
});
