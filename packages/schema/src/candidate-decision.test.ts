import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_DECISION_KIND_DELEGABLE_VERB,
  CANDIDATE_DECISION_KINDS,
  candidateDecisionKindSchema,
  candidateDecisionSchema,
  candidateDecisionsPageSchema,
  candidateDecisionsTopSchema,
  decidedRecordSchema,
} from "./candidate-decision";

const subject = { companyName: "Acme Ltd.", jobTitle: "Founding Engineer" };

const agreementDecision = {
  kind: "agreement",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-01T08:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: null },
  threadId: randomUUID(),
} as const;

const slotDecision = {
  kind: "slot",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-01T09:00:00Z"),
  subject,
  agreementId: null,
  slots: [
    { slotId: randomUUID(), startsAt: new Date("2026-07-20T02:00:00Z"), endsAt: null },
    {
      slotId: randomUUID(),
      startsAt: new Date("2026-07-21T02:00:00Z"),
      endsAt: new Date("2026-07-21T03:00:00Z"),
    },
  ],
} as const;

const continueDecision = {
  kind: "continue",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-01T12:00:00Z"),
  subject,
  jobId: randomUUID(),
  agreementId: null,
  threadId: null,
  slotId: randomUUID(),
} as const;

const retiredMeetDecision = {
  kind: "meet",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-02T09:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: null },
  jobId: randomUUID(),
  latestMessageAt: new Date("2026-07-03T09:00:00Z"),
  preview: "Nice to meet you. Could we…",
} as const;

const materialDecision = {
  kind: "material",
  ref: randomUUID(),
  waitingSince: new Date("2026-07-02T12:00:00Z"),
  subject,
  jobId: randomUUID(),
  agreementId: null,
  materialKind: "portfolio",
  detail: null,
  origin: "adhoc",
  note: "Please send the latest version",
} as const;

const frameDecision = {
  kind: "frame",
  ref: "salary",
  waitingSince: new Date("2026-07-06T09:00:00Z"),
  subject: { companyName: "", jobTitle: null },
  admittedCount: 4,
} as const;

const factDecision = {
  kind: "fact",
  ref: "proficiency:typescript",
  waitingSince: new Date("2026-07-07T09:00:00Z"),
  subject: { companyName: "", jobTitle: null },
  suggestion: {
    ruleKey: "skill_proficiency_missing",
    target: { sectionId: "proficiency" },
    factName: "TypeScript",
    sourceEvent: {
      occurredAt: new Date("2026-07-07T09:00:00Z"),
      jobId: "33333333-3333-4333-8333-333333333333",
      threadId: null,
      count: 2,
    },
    sourceRef: "proficiency:typescript",
  },
} as const;

const matchDecision = {
  kind: "match",
  ref: "44444444-4444-4444-8444-444444444444",
  waitingSince: new Date("2026-07-08T09:00:00Z"),
  subject: { companyName: "Aoba Instruments Ltd.", jobTitle: "SRE" },
  jobId: "44444444-4444-4444-8444-444444444444",
  organizationId: "55555555-5555-4555-8555-555555555555",
  origin: "round",
  proposal: null,
  round: 1,
  position: 3,
  facts: {
    title: "SRE",
    summary: null,
    baseSalary: { currency: "JPY", min: 8_000_000, max: 11_000_000, unit: "YEAR" },
    remote: "hybrid",
    published: true,
  },
  fit: { salary: "fit", workstyle: "near", occupation: "out", location: "none" },
  // The draft box opens empty until the round's draft job writes, the star is off.
  draft: null,
  cardId: "5c3a7d1e-2b4f-4a6c-8d9e-0f1a2b3c4d5e",
  saved: false,
} as const;

describe("candidateDecisionKindSchema", () => {
  it("accepts exactly the eight kinds of decisions for candidates", () => {
    expect(CANDIDATE_DECISION_KINDS).toEqual([
      "proposal",
      "agreement",
      "slot",
      "continue",
      "material",
      "frame",
      "fact",
      "match",
    ]);
    for (const retired of ["confirm", "apply", "consult", "permission", "meet"]) {
      expect(candidateDecisionKindSchema.safeParse(retired).success).toBe(false);
    }
  });
});

describe("candidateDecisionSchema", () => {
  it("parses one fixture row of each kind", () => {
    expect(candidateDecisionSchema.parse(agreementDecision)).toEqual(agreementDecision);
    expect(candidateDecisionSchema.parse(slotDecision)).toEqual(slotDecision);
    expect(candidateDecisionSchema.parse(continueDecision)).toEqual(continueDecision);
    expect(candidateDecisionSchema.parse(materialDecision)).toEqual(materialDecision);
    expect(candidateDecisionSchema.parse(frameDecision)).toEqual(frameDecision);
    expect(candidateDecisionSchema.parse(factDecision)).toEqual(factDecision);
    expect(candidateDecisionSchema.parse(matchDecision)).toEqual(matchDecision);
  });

  it("proposal is the company's terms row alone: terms is required and never null, and a jobs key — the retired job rows — is refused", () => {
    const proposalDecision = {
      kind: "proposal",
      ref: randomUUID(),
      waitingSince: new Date("2026-07-01T08:00:00Z"),
      subject: { companyName: "Acme Ltd.", jobTitle: null },
      terms: {
        agreementId: randomUUID(),
        offeredAt: new Date("2026-07-01T08:00:00Z"),
        answer: null,
      },
    };
    expect(candidateDecisionSchema.parse(proposalDecision)).toEqual(proposalDecision);
    expect(candidateDecisionSchema.safeParse({ ...proposalDecision, jobs: [] }).success).toBe(
      false,
    );
    expect(candidateDecisionSchema.safeParse({ ...proposalDecision, terms: null }).success).toBe(
      false,
    );
    const { terms: _terms, ...bare } = proposalDecision;
    expect(candidateDecisionSchema.safeParse(bare).success).toBe(false);
  });

  it("match keys on the job (ref = jobId), carries the round, the position, the facts fragment and the four-axis fit", () => {
    expect(
      candidateDecisionSchema.safeParse({ ...matchDecision, ref: matchDecision.organizationId })
        .success,
    ).toBe(false);
    expect(candidateDecisionSchema.safeParse({ ...matchDecision, round: 0 }).success).toBe(false);
    expect(
      candidateDecisionSchema.safeParse({
        ...matchDecision,
        fit: { ...matchDecision.fit, salary: "inside" },
      }).success,
    ).toBe(false);
  });

  it("a match card is a round card holding its place or a proposal card holding its proposal and no place; a round card may carry an open proposal too", () => {
    const proposal = { offeredAt: new Date("2026-07-09T09:00:00Z") };
    const proposed = {
      ...matchDecision,
      origin: "proposal",
      proposal,
      round: null,
      position: null,
    };
    expect(candidateDecisionSchema.parse(proposed)).toEqual(proposed);
    expect(candidateDecisionSchema.parse({ ...matchDecision, proposal })).toEqual({
      ...matchDecision,
      proposal,
    });
    for (const broken of [
      { ...matchDecision, round: null },
      { ...matchDecision, position: null },
      { ...proposed, proposal: null },
      { ...proposed, round: 1 },
      { ...proposed, position: 0 },
      { ...matchDecision, origin: "search" },
    ]) {
      expect(candidateDecisionSchema.safeParse(broken).success).toBe(false);
    }
  });

  it("fact keys on the suggestion's own sourceRef, dates on the fact's newest recording, and carries the empty-name subject", () => {
    // The ref IS the sourceRef: a decision whose ref names another fact is refused.
    expect(candidateDecisionSchema.safeParse({ ...factDecision, ref: "skills" }).success).toBe(
      false,
    );
    // The one date: waitingSince equals the source event's occurredAt.
    expect(
      candidateDecisionSchema.safeParse({
        ...factDecision,
        waitingSince: new Date("2026-07-08T09:00:00Z"),
      }).success,
    ).toBe(false);
    // The ref honours the sourceRef ceiling.
    expect(
      candidateDecisionSchema.safeParse({
        ...factDecision,
        ref: "x".repeat(129),
        suggestion: { ...factDecision.suggestion, sourceRef: "x".repeat(129) },
      }).success,
    ).toBe(false);
    // No counterpart fields: a job id on the fact arm is refused (strictObject).
    expect(
      candidateDecisionSchema.safeParse({ ...factDecision, jobId: randomUUID() }).success,
    ).toBe(false);
    // The lifted suggestion is the canonical one: a payload-only field is refused.
    expect(
      candidateDecisionSchema.safeParse({
        ...factDecision,
        suggestion: { ...factDecision.suggestion, title: "x" },
      }).success,
    ).toBe(false);
  });

  it("frame keys on the axis vocabulary, counts at least one admitted job, and carries the empty-name subject", () => {
    expect(candidateDecisionSchema.safeParse({ ...frameDecision, ref: randomUUID() }).success).toBe(
      false,
    );
    expect(candidateDecisionSchema.safeParse({ ...frameDecision, ref: "band" }).success).toBe(
      false,
    );
    expect(candidateDecisionSchema.safeParse({ ...frameDecision, admittedCount: 0 }).success).toBe(
      false,
    );
    expect(
      candidateDecisionSchema.safeParse({ ...frameDecision, admittedCount: 2.5 }).success,
    ).toBe(false);
    // strictObject: the derived card never grows a jobId axis silently.
    expect(
      candidateDecisionSchema.safeParse({ ...frameDecision, jobId: randomUUID() }).success,
    ).toBe(false);
  });

  it("continue is slot-anchored: slotId is required and must be a uuid", () => {
    const { slotId: _dropped, ...withoutSlot } = continueDecision;
    expect(candidateDecisionSchema.safeParse(withoutSlot).success).toBe(false);
    expect(
      candidateDecisionSchema.safeParse({ ...continueDecision, slotId: "not-a-uuid" }).success,
    ).toBe(false);
  });

  it("continue names exactly one seat: the agreed terms carry agreementId + threadId with jobId null; neither/both refuse (ADR-0229)", () => {
    const agreementId = randomUUID();
    const onTerms = {
      ...continueDecision,
      jobId: null,
      agreementId,
      threadId: randomUUID(),
      subject: { companyName: "Acme Ltd.", jobTitle: null },
    };
    expect(candidateDecisionSchema.parse(onTerms)).toEqual(onTerms);
    expect(candidateDecisionSchema.safeParse({ ...continueDecision, jobId: null }).success).toBe(
      false,
    );
    expect(candidateDecisionSchema.safeParse({ ...continueDecision, agreementId }).success).toBe(
      false,
    );
  });

  it("material locks its vocabularies: job material kinds only, origin closed, and the queue never carries a resolved status field", () => {
    expect(
      candidateDecisionSchema.safeParse({ ...materialDecision, materialKind: "certificate" })
        .success,
    ).toBe(false);
    expect(
      candidateDecisionSchema.safeParse({ ...materialDecision, origin: "manual" }).success,
    ).toBe(false);
    expect(candidateDecisionSchema.safeParse({ ...materialDecision, status: "open" }).success).toBe(
      false,
    );
    expect(
      candidateDecisionSchema.parse({
        ...materialDecision,
        materialKind: "other",
        detail: "Reference letter",
        origin: "declaration",
        note: null,
      }).kind,
    ).toBe("material");
  });

  it("material names exactly one seat: an ask filed on the agreed terms carries agreementId with jobId null; neither/both refuse (ADR-0229)", () => {
    const agreementId = randomUUID();
    const onTerms = {
      ...materialDecision,
      jobId: null,
      agreementId,
      materialKind: "identity",
      origin: "offer",
      subject: { companyName: "Acme Ltd.", jobTitle: null },
    };
    expect(candidateDecisionSchema.parse(onTerms)).toEqual(onTerms);
    expect(candidateDecisionSchema.safeParse({ ...materialDecision, jobId: null }).success).toBe(
      false,
    );
    expect(candidateDecisionSchema.safeParse({ ...materialDecision, agreementId }).success).toBe(
      false,
    );
  });

  it("refuses an unknown kind and a kind/payload mismatch", () => {
    expect(
      candidateDecisionSchema.safeParse({ ...continueDecision, kind: "confirm" }).success,
    ).toBe(false);
    expect(candidateDecisionSchema.safeParse(retiredMeetDecision).success).toBe(false);
    // A slot decision must carry slots — the continue payload does not satisfy it.
    expect(candidateDecisionSchema.safeParse({ ...continueDecision, kind: "slot" }).success).toBe(
      false,
    );
  });

  it("refuses an empty slot list — a slot decision exists only while slots await a response", () => {
    expect(candidateDecisionSchema.safeParse({ ...slotDecision, slots: [] }).success).toBe(false);
  });
});

describe("candidate decision page and top shapes", () => {
  it("parses a mixed page and refuses a page without entries", () => {
    const page = {
      entries: [slotDecision, continueDecision, materialDecision],
    };
    expect(candidateDecisionsPageSchema.parse(page)).toEqual(page);
    expect(candidateDecisionsPageSchema.parse({ entries: [] })).toEqual({ entries: [] });
    expect(candidateDecisionsPageSchema.safeParse({}).success).toBe(false);
  });

  it("parses the kind-keyed top record and refuses a kind-mismatched bucket entry", () => {
    const top = {
      proposal: { entries: [], totalCount: 0 },
      agreement: { entries: [agreementDecision], totalCount: 1 },
      slot: { entries: [slotDecision], totalCount: 4 },
      continue: { entries: [continueDecision], totalCount: 1 },
      material: { entries: [materialDecision], totalCount: 1 },
      frame: { entries: [frameDecision], totalCount: 1 },
      fact: { entries: [factDecision], totalCount: 3 },
      match: { entries: [matchDecision], totalCount: 20 },
    };
    expect(candidateDecisionsTopSchema.parse(top)).toEqual(top);
    expect(
      candidateDecisionsTopSchema.safeParse({
        ...top,
        slot: { entries: [continueDecision], totalCount: 1 },
      }).success,
    ).toBe(false);
    // strictObject: the retired buckets never come back silently.
    for (const retired of ["apply", "meet"]) {
      expect(
        candidateDecisionsTopSchema.safeParse({ ...top, [retired]: { entries: [], totalCount: 0 } })
          .success,
        retired,
      ).toBe(false);
    }
  });
});

describe("decidedRecordSchema and patrol transfer table", () => {
  it("locks the patrol transfer table: only slot maps onto the one delegation verb, the rest are the person's own", () => {
    // The `satisfies Record<CandidateDecisionKind, DelegationVerb | null>` on
    // the constant is the compile-time half (a new kind refuses to build
    // without a row); this pins the rulings themselves.
    expect(CANDIDATE_DECISION_KIND_DELEGABLE_VERB).toEqual({
      proposal: null,
      agreement: null,
      slot: "slots",
      continue: null,
      material: null,
      frame: null,
      fact: null,
      match: null,
    });
  });

  it("parses one record per arm; only a slot, an interest and a fact name what was answered", () => {
    const base = { ref: randomUUID(), decidedAt: new Date("2026-07-05T09:00:00Z"), subject };
    const interviewStartsAt = new Date("2026-07-20T01:00:00Z");
    const slotRecord = {
      recordType: "slot",
      ...base,
      outcome: "declined",
      slotStatus: "confirmed",
      interviewStartsAt,
    };
    const interestRecord = {
      recordType: "interest",
      ...base,
      jobId: randomUUID(),
      outcome: "interested",
      via: "proposal",
    };
    const factRecord = {
      recordType: "fact",
      ...base,
      subject: { companyName: "", jobTitle: null },
      ruleKey: "skill_proficiency_missing",
      sourceRef: "proficiency:typescript",
      outcome: "written",
    };
    const agreementRecord = { recordType: "agreement", ...base, via: "chat" };
    const applyRecord = { recordType: "apply", ...base };
    const records = [
      slotRecord,
      { recordType: "interview", ...base, interviewStartsAt },
      interestRecord,
      { ...interestRecord, outcome: "withdrawn", via: "conversation" },
      agreementRecord,
      applyRecord,
      { recordType: "continue", ...base },
      { recordType: "mutual", ...base },
      factRecord,
      { ...factRecord, outcome: "none" },
      { ...factRecord, outcome: "later" },
    ];
    for (const record of records) {
      expect(decidedRecordSchema.parse(record), record.recordType).toEqual(record);
    }

    // Each case changes one thing in a record that parses above.
    const { via: _via, ...withoutVia } = interestRecord;
    const { jobId: _jobId, ...withoutJob } = interestRecord;
    const refused = {
      "a slot answered with another arm's word": { ...slotRecord, outcome: "interested" },
      "a fact answered with an unknown word": { ...factRecord, outcome: "dismissed" },
      "an application that names an outcome": { ...applyRecord, outcome: "applied" },
      "an agreement that names a job": { ...agreementRecord, jobId: randomUUID() },
      "a fact that names a job": { ...factRecord, jobId: randomUUID() },
      "an interest without what its verb answered": withoutVia,
      "an interest without the job its chat hangs on": withoutJob,
      "the interest record under its old name": { ...interestRecord, recordType: "meet" },
      "the retired consultation record": { ...applyRecord, recordType: "consult" },
    };
    for (const [name, record] of Object.entries(refused)) {
      expect(decidedRecordSchema.safeParse(record).success, name).toBe(false);
    }
  });
});
